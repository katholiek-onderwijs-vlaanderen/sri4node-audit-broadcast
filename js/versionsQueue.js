const fetch = require('fetch-retry')(global.fetch);

const PQueue = require('p-queue');
const queue = new PQueue({ concurrency: 2 });
/** the keys of the jobs that are in the queue (or running), so a job is never queued twice */
const queuedKeys = new Set();
/** @type {import('sri4node').TListenSubscription | undefined} */
let listenSubscription;
const { cleanupDocument } = require('./utils.js');

/**
 * Internal settings (not configurable by the user of the plugin, only overridden by the tests).
 */
const settings = {
  /** max delay between 2 retries (the delay doubles after every retry: 0.5s, 1s, 2s, 4s, ...) */
  maxRetryDelayMs: 60_000,
  /** max time to wait for a response body before giving up on reading it */
  bodyReadTimeoutMs: 10_000,
  /** max number of bytes of a response body that will be logged */
  logBodyMaxBytes: 2_000,
};

/**
 * The delay before the next retry: exponential backoff, but never more than maxRetryDelayMs
 * (otherwise, after a long outage of the /versions api, it could take hours or even days
 * before the next attempt).
 *
 * @param {number} attempt (0 for the first retry)
 * @returns {number} delay in ms
 */
function retryDelay(attempt) {
  return Math.min(Math.pow(2, attempt) * 500, settings.maxRetryDelayMs);
}

/**
 * Read the body of a fetch Response as text, but never wait longer than timeoutMs
 * (a server could send the headers and then stall while sending the body),
 * and optionally stop reading after maxBytes.
 *
 * @param {Response} response
 * @param {number} timeoutMs
 * @param {number} [maxBytes] if set, the result will be truncated to (about) this many bytes
 * @returns {Promise<string>}
 */
async function readBodyText(response, timeoutMs, maxBytes = undefined) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let truncated = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timeout after ${timeoutMs}ms while reading the response body`)),
      timeoutMs,
    );
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      text += decoder.decode(value, { stream: true });
      size += value.byteLength;
      if (maxBytes !== undefined && size > maxBytes) {
        truncated = true;
        break;
      }
    }
    text += decoder.decode();
  } finally {
    clearTimeout(timer);
    // stop the download of the rest of the body (if any)
    reader.cancel().catch(() => {});
  }
  return truncated ? `${text.slice(0, maxBytes)}... (truncated)` : text;
}

/**
 * @param {string} text
 * @param {number} maxLength
 * @returns {string}
 */
function truncate(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength)}... (truncated)` : text;
}

/**
 * @typedef {import('sri4node')} TSri4Node
 * @typedef {import('sri4node').TSriConfig} TSriConfig
 * @typedef {import('sri4node').TPluginConfig} TPluginConfig
 *
 * @typedef {import('./index.d.ts').TSri4NodeAuditBroadcastPluginConfig} TSri4NodeAuditBroadcastPluginConfig
 */

/**
 * When fetch followed one or more redirects, the final status code belongs to another url than the
 * one we sent the PUT to (for example a login page of an oauth valve when the request was not
 * authenticated), so that should be clear in the log.
 * The query string is left out, because it may contain things like an oauth state or client id.
 *
 * @param {Response} resp
 * @returns {string}
 */
function redirectedInfo(resp) {
  if (!resp.redirected) {
    return '';
  }
  let finalUrl;
  try {
    const url = new URL(resp.url);
    finalUrl = url.origin + url.pathname;
  } catch {
    finalUrl = '<unknown url>';
  }
  return ` (after being redirected to ${finalUrl}, which may indicate that the request was not authenticated)`;
}

/**
 * Remove a version from the versionsQueue after the /versions api has accepted it (or already had it).
 * A failure is logged here (and not in the catch-all of putVersion), because the version WAS sent,
 * so the /versions api is not the problem. The version stays in the queue and will be sent again
 * at the next startup, which is harmless ('same.version').
 *
 * @param {TSri4Node} sri4node
 * @param {*} db
 * @param {string} key
 */
async function removeFromVersionsQueue(sri4node, db, key) {
  try {
    await db.any('DELETE FROM "versionsQueue" WHERE key = $1', key);
  } catch (error) {
    // sri4node.error only logs its first argument, so pass one object (it will log the error
    // structured, including its stack and cause)
    sri4node.error({
      msg:
        `[putVersion] WARNING: version with key ${key} was sent to the /versions Api, but could not be ` +
        'removed from the versionsQueue (it will be sent again at the next startup)!',
      error,
    });
  }
}

/**
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {import('./index.d.ts').TSriVersionResource} versionApiDoc
 * @returns
 */
const putVersion = async function (sri4node, pluginConfig, db, versionApiDoc) {
  sri4node.debug('sri-audit', '[sri-audit] putVersion /versions/' + versionApiDoc.key);
  try {
    const type = sri4node.utils.urlToTypeAndKey(versionApiDoc.resource).type;
    const cleanVersionApiDoc = {
      ...versionApiDoc,
      document: cleanupDocument(pluginConfig?.omitProperties?.[type], versionApiDoc.document),
    };
    const url = pluginConfig.versionApiBase + '/versions/' + versionApiDoc.key;
    sri4node.debug('sri-audit', 'GOING TO PUT ' + url);
    sri4node.debug('sri-audit', '[sri-audit] sending version ' + cleanVersionApiDoc.key);
    const resp = await fetch(url, {
      method: 'PUT',
      body: JSON.stringify(cleanVersionApiDoc),
      headers: {
        ...pluginConfig.headers,
        'content-type': 'application/json; charset=utf-8',
      },

      // retry options
      retryDelay: function (attempt, _error, _response) {
        return retryDelay(attempt);
      },
      retryOn: async function (attempt, error, response) {
        // retry on any network error, or 5xx status codes
        if (error !== null || response.status >= 500) {
          let reason;
          if (error) {
            reason = error;
          } else {
            let responseText;
            try {
              responseText = await readBodyText(
                response,
                settings.bodyReadTimeoutMs,
                settings.logBodyMaxBytes,
              );
            } catch (e) {
              responseText = `<could not read response body: ${e?.message ?? e}>`;
            }
            reason = `response status ${response.status} ${response.statusText}: ${responseText}`;
          }
          console.log(
            `[sri-audit] retrying ${url}, attempt number ${attempt + 1} caused by ${reason}`,
          );
          return true;
        }
        return false;
      },
    });

    if (resp.status === 201 || resp.status === 200) {
      // we don't need the body
      resp.body?.cancel().catch(() => {});
      await removeFromVersionsQueue(sri4node, db, versionApiDoc.key);
      sri4node.debug('sri-audit', '[putVersion] success');
    } else {
      const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
      let bodyText;
      try {
        bodyText = await readBodyText(resp, settings.bodyReadTimeoutMs);
      } catch (e) {
        // the api did answer (with an error status code), so don't let this end up in the
        // catch-all below
        bodyText = `<could not read response body: ${e?.message ?? e}>`;
      }
      /** @type {any} */
      let body = bodyText;
      if (contentType.includes('json') && bodyText.length > 0) {
        try {
          body = JSON.parse(bodyText);
        } catch (e) {
          // not valid json: keep the text
        }
      }

      if (
        Array.isArray(body?.errors) &&
        body.errors.some((error) => error?.code === 'same.version')
      ) {
        await removeFromVersionsQueue(sri4node, db, versionApiDoc.key);
        sri4node.debug('sri-audit', '[sri-audit] version was same version.');
      } else {
        const loggedBody = truncate(
          body && body.errors
            ? JSON.stringify(body.errors, null, 2)
            : typeof body === 'string'
              ? body
              : JSON.stringify(body),
          settings.logBodyMaxBytes,
        );
        // sri4node.error only logs its first argument, so everything must be in one string
        sri4node.error(
          `[putVersion] WARNING: putting doc with key ${versionApiDoc.key} failed with status code: ${resp.status}` +
            redirectedInfo(resp) +
            `: ${loggedBody || '<empty body>'}`,
        );
      }
    }
  } catch (error) {
    // sri4node.error only logs its first argument, so pass one object (it will log the error
    // structured, including its stack and cause)
    sri4node.error({
      msg:
        `[putVersion] WARNING: failed to send version with key ${versionApiDoc?.key} to the /versions Api ` +
        '(it stays in the versionsQueue)! Make sure the versions queue does not get stuck!',
      error,
    });
    return;
  }
};

/**
 *
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {*} db
 * @param {string} jobkey
 */
async function runJob(sri4node, pluginConfig, db, jobkey) {
  try {
    //get the item from the DB
    sri4node.debug('sri-audit', '[sri-audit] starting job ' + jobkey);
    let job = await db.oneOrNone('SELECT * FROM "versionsQueue" WHERE key = $1', jobkey);
    if (job === null) {
      // already handled (e.g. it was queued both at startup and by its notification)
      sri4node.debug('sri-audit', '[sri-audit] job ' + jobkey + ' is not in the queue anymore');
      return;
    }
    //run it
    await putVersion(sri4node, pluginConfig, db, job.document);
  } catch (ex) {
    // sri4node.error only logs its first argument, so pass one object (it will log the error
    // structured, including its stack and cause)
    sri4node.error({ msg: `[sri-audit] WARNING: failed to handle job ${jobkey}`, error: ex });
  }
}

/**
 * Adds the job to the queue, unless it is already in it.
 *
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {*} db
 * @param {string} jobkey
 */
function enqueueJob(sri4node, pluginConfig, db, jobkey) {
  if (queuedKeys.has(jobkey)) {
    return;
  }
  queuedKeys.add(jobkey);
  queue.add(async function () {
    try {
      await runJob(sri4node, pluginConfig, db, jobkey);
    } finally {
      queuedKeys.delete(jobkey);
    }
  });
}

/**
 * LISTENs for the notifications of the trigger on "versionsQueue" (see installTriggers).
 *
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {import('sri4node').TSriDatabase} db
 */
async function runListener(sri4node, pluginConfig, db) {
  let listenCount = 0;
  // sri4node reconnects the LISTEN connection itself when it drops, and then calls onListen again
  listenSubscription = await db.listen(
    'versionsQueueinserted',
    (jobkey) => {
      sri4node.debug('sri-audit', `[onNotification] Received version: ${jobkey}`);
      if (jobkey !== 'test') {
        enqueueJob(sri4node, pluginConfig, db, jobkey);
      }
    },
    async () => {
      listenCount += 1;
      if (listenCount > 1) {
        // the notifications sent while the connection was down are lost: catch up from the table
        sri4node.debug('sri-audit', '[sri-audit] listening again after a reconnect, catching up');
        await runJobsFromDB(sri4node, pluginConfig, db);
      }
    },
  );
}

/**
 *
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {*} db
 */
async function runJobsFromDB(sri4node, pluginConfig, db) {
  const jobsToRun = await db.any('SELECT key FROM "versionsQueue"');
  sri4node.debug('sri-audit', '[sri-audit] found ' + jobsToRun.length + ' versions on startup');
  for (let job of jobsToRun) {
    sri4node.debug('sri-audit', '[sri-audit] adding job ' + job.key + ' to queue');
    enqueueJob(sri4node, pluginConfig, db, job.key);
  }
}

/**
 *
 * @param {*} db
 */
async function installTriggers(db) {
  const plpgsql = `
    DO $___$
      BEGIN

      CREATE OR REPLACE FUNCTION notify_versionsQueueinserted()
        RETURNS trigger AS $$
      DECLARE
      BEGIN
        PERFORM pg_notify(
          CAST('versionsQueueinserted' AS text),
          NEW.key::text);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      drop trigger IF EXISTS notify_versionsQueueinserted on "versionsQueue";

      if not exists (select 1 from pg_trigger where tgname = 'notify_versionsQueueinserted') then
          CREATE TRIGGER notify_versionsQueueinserted
            AFTER INSERT ON "versionsQueue"
            FOR EACH ROW
            EXECUTE PROCEDURE notify_versionsQueueinserted();
      end if;

      END
      $___$
      LANGUAGE 'plpgsql';
    `;
  await db.query(plpgsql);
}

exports = module.exports = {
  /**
   *
   * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
   * @param {TSriConfig} _sriConfig
   * @param {import('sri4node').TSriDatabase} db
   * @param {TSri4Node} sri4node
   */
  init: async function (pluginConfig, _sriConfig, db, sri4node) {
    sri4node.debug('sri-audit', '[init] Start version queue');
    await installTriggers(db);
    // listen first: a version inserted in between is then queued once (by its notification or
    // by runJobsFromDB), instead of not at all
    await runListener(sri4node, pluginConfig, db);
    runJobsFromDB(sri4node, pluginConfig, db);
  },

  /**
   * Tries to stop the listeners and close the connection to the database.
   */
  close: async () => {
    if (listenSubscription) {
      await listenSubscription.unlisten();
      listenSubscription = undefined;
    }
  },

  /**
   * Only exported for testing purposes.
   */
  _putVersion: putVersion,
  _runJob: runJob,
  _retryDelay: retryDelay,
  _settings: settings,
};

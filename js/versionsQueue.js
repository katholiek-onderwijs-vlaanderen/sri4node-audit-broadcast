const fetch = require('fetch-retry')(global.fetch);

const PQueue = require('p-queue');
const queue = new PQueue({ concurrency: 2 });
const dblistener = require('./dblistener.js');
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
      await db.any('DELETE FROM "versionsQueue" WHERE key = $1', versionApiDoc.key);
      sri4node.debug('sri-audit', '[putVersion] success');
    } else {
      const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
      let bodyText;
      try {
        bodyText = await readBodyText(resp, settings.bodyReadTimeoutMs);
      } catch (e) {
        // the api did answer (with an error status code), so don't let this end up in the
        // 'could not connect' catch below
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
        await db.any('DELETE FROM "versionsQueue" WHERE key = $1', versionApiDoc.key);
        sri4node.debug('sri-audit', '[sri-audit] version was same version.');
      } else {
        sri4node.error(
          `[putVersion] WARNING: putting doc with key ${versionApiDoc.key} failed with status code: ${resp.status}`,
          truncate(
            body && body.errors
              ? JSON.stringify(body.errors, null, 2)
              : typeof body === 'string'
                ? body
                : JSON.stringify(body),
            settings.logBodyMaxBytes,
          ),
        );
      }
    }
  } catch (error) {
    sri4node.error(
      'Could not connect to the /versions Api! Make sure the versions queue does not get stuck!',
      error,
    );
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
    let job = await db.one('SELECT * FROM "versionsQueue" WHERE key = $1', jobkey);
    //run it
    await putVersion(sri4node, pluginConfig, db, job.document);
  } catch (ex) {
    sri4node.error('[sri-audit] WARNING: failed to handle ' + jobkey + ' error: ' + ex.message);
  }
}

/**
 *
 * @param {TSri4Node} sri4node
 * @param {TSri4NodeAuditBroadcastPluginConfig} pluginConfig
 * @param {*} db
 */
async function runListener(sri4node, pluginConfig, db) {
  dblistener.connect(
    'versionsQueueinserted',
    function (err) {
      sri4node.debug('sri-audit', err);
    },
    async function (job) {
      if (job != 'test') {
        queue.add(async function () {
          await runJob(sri4node, pluginConfig, db, job);
        });
      }
    },
    db,
    sri4node,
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
    queue.add(async function () {
      sri4node.debug('sri-audit', '[sri-audit] adding job ' + job.key + ' to queue');
      await runJob(sri4node, pluginConfig, db, job.key);
    });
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
   * @param {import('pg-promise').IDatabase} db
   * @param {TSri4Node} sri4node
   */
  init: async function (pluginConfig, _sriConfig, db, sri4node) {
    sri4node.debug('sri-audit', '[init] Start version queue');
    await installTriggers(db);
    runJobsFromDB(sri4node, pluginConfig, db);
    runListener(sri4node, pluginConfig, db);
  },

  /**
   * Tries to stop the listeners and close the connection to the database.
   */
  close: async () => {
    dblistener.close();
  },

  /**
   * Only exported for testing purposes.
   */
  _putVersion: putVersion,
  _retryDelay: retryDelay,
  _settings: settings,
};

// mocha test suite to check if doAudit function works properly
import { assert } from 'chai';
import sinon from 'sinon';

import * as sri4node from 'sri4node';

// express only serves the mocked /versions api; the sri4node api under test runs on Hono
import express from 'express'; // defazult import
import { Hono } from 'hono';
import { Server } from 'http';
const { default: sleep } = await import('await-sleep');

// require the plugin
const auditPluginCJS = await import('../js/index.js');
import * as auditPluginESM from '../js/index.mjs';

const { setByPath, cleanupDocument } = await import('../js/utils.js');
const {
  _putVersion: putVersion,
  _runJob: runJob,
  _retryDelay: retryDelay,
  _settings: versionsQueueSettings,
} = (await import('../js/versionsQueue.js')).default;

// const { default: sri4nodeAuditBroadcastPluginFactory } = await import('../js/index.js');

/**
 * Do a GET (or other operation if fetchRequestOptions is used) to the given URL, and check if the response is 200.
 * Return the parsed JSON.
 *
 * @param {string} url
 * @param {RequestInit} fetchRequestOptions
 * @param {number} expectedResponseCode (default 200)
 * @returns {Promise<Record<string, any>>}
 */
async function fetchAndCheck(url, fetchRequestOptions = undefined, expectedResponseCode = 200) {
  const apiResp = await fetch(url, fetchRequestOptions);
  if (apiResp.status !== expectedResponseCode) {
    assert.fail(
      `Expected status code ${expectedResponseCode}, got ${apiResp.status}. Response body: ${await apiResp.text()}`,
    );
  }
  try {
    const respText = await apiResp.text();
    if (respText.length > 0 && apiResp.headers.get('Content-Type')?.includes('application/json')) {
      /** @type {Record<string, any>} */
      const respJson = JSON.parse(respText);
      return respJson;
    } else {
      return JSON.parse(JSON.stringify(respText));
    }
  } catch (e) {
    const respText = await apiResp.text();
    return JSON.parse(JSON.stringify(respText));
  }
}

/**
 * The sinon spy that will be used to check if the version API was called correctly.
 * @type {import('sinon').SinonSpy}
 */
const versionApiPutHandlerSpy = sinon.spy((req, res) =>
  res.status(200).json({ key: req.params.key }),
);

/**
 * Creates an express app running on port 3000 that will serve the version API.
 * The listening Server instance will be returned, so it can be closed afterwards.
 */
async function startVersionApiServer() {
  const versionApiHttpServer = express();
  versionApiHttpServer.use(express.json());
  versionApiHttpServer.put('/versions/:key', versionApiPutHandlerSpy);
  return versionApiHttpServer.listen(3000);
}

//////////////////////////////////
// first test individual functions
//////////////////////////////////
describe('======== Unit tests ========', () => {
  describe('setByPath', () => {
    it('should set a value in an object by a path', () => {
      const obj = {};
      setByPath(obj, ['a', 'b', 'c'], 123);
      assert.deepEqual(obj, { a: { b: { c: 123 } } });
    });
    it('should also support intermediate arrays', () => {
      const obj = { a: [] };
      setByPath(obj, ['a', 2, 'c'], 123);
      assert.deepEqual(obj, { a: [undefined, undefined, { c: 123 }] });
    });
  });

  describe('cleanupDocument', () => {
    it('should remove all properties as configured in omitProperties and no more', () => {
      const dirtyDoc = {
        key: '123',
        src: 'test',
        longSrc: 'this one should be removed',
        $$something: 'this one should be removed as well',
        $$somethingElse: 'this one should NOT be removed',
      };
      const dirtyDocCopy = JSON.parse(JSON.stringify(dirtyDoc));
      const cleanDoc = cleanupDocument(['longSrc', '\\$\\$something'], dirtyDocCopy);

      // assert that dirtyDocCopy is not modified
      assert.deepEqual(dirtyDocCopy, dirtyDoc);

      assert.deepEqual(cleanDoc, {
        key: '123',
        src: 'test',
      });

      assert.deepEqual(cleanupDocument(['longSrc', '[$][$]something'], dirtyDocCopy), {
        key: '123',
        src: 'test',
      });
    });
    it('should not fail if a property in omitProperties does not exist', () => {
      const dirtyDoc = {
        key: '123',
        src: 'test',
      };
      const dirtyDocCopy = JSON.parse(JSON.stringify(dirtyDoc));
      const cleanDoc = cleanupDocument(['longSrc', '[$][$]something'], dirtyDocCopy);

      // assert that dirtyDocCopy is not modified
      assert.deepEqual(dirtyDocCopy, dirtyDoc);

      assert.deepEqual(cleanDoc, {
        key: '123',
        src: 'test',
      });
    });
    it('should leave the document untouched when omitProperties is null or not an array', () => {
      const dirtyDoc = {
        key: '123',
        src: 'test',
        longSrc: 'this one should not be removed in this test',
        $$something: 'this one should not be removed either in this test',
      };
      const dirtyDocCopy = JSON.parse(JSON.stringify(dirtyDoc));
      const cleanDoc = cleanupDocument(undefined, dirtyDocCopy);

      // assert that dirtyDocCopy is not modified
      assert.deepEqual(dirtyDocCopy, dirtyDoc);

      assert.deepEqual(cleanDoc, dirtyDoc);
    });

    it('should support regex strings to match the path(s)', () => {
      const dirtyDoc = {
        key: '123',
        src: 'test',
        longSrc: 'this one should be removed',
        longSomethingElse: 'this one should be removed',
        $$something: 'this one should be removed as well',
        $$anotherDollarProperty: 'this one should be removed as well',
        someArray: [
          { a: 1, b: 'test1', c: true },
          { a: 2, b: 'test2', c: false },
          { a: 3, b: 'test3', c: true },
        ],
      };
      const dirtyDocCopy = JSON.parse(JSON.stringify(dirtyDoc));
      const cleanDoc = cleanupDocument(
        ['long.*', '\\$\\$.*', 'someArray[.][0-9]+[.]b'],
        dirtyDocCopy,
      );

      // assert that dirtyDocCopy is not modified
      assert.deepEqual(dirtyDocCopy, dirtyDoc);

      assert.deepEqual(cleanDoc, {
        key: '123',
        src: 'test',
        someArray: [
          { a: 1, c: true },
          { a: 2, c: false },
          { a: 3, c: true },
        ],
      });

      const cleanDoc2 = cleanupDocument(
        ['long.*', '\\$\\$.*', 'someArray[.]1[.][bc]'],
        dirtyDocCopy,
      );
      assert.deepEqual(cleanDoc2, {
        key: '123',
        src: 'test',
        someArray: [{ a: 1, b: 'test1', c: true }, { a: 2 }, { a: 3, b: 'test3', c: true }],
      });

      // how to remove all properties with a certain name, regardless of how deeply they are nested
      const dirtyDoc2 = {
        a: '123',
        toremove: 'this one should be removed',
        b: 'keep this one',
        c: { d: '123', toremove: true, e: 'keep this one' },
        someArray: [
          { a: 1, b: 'test1', toremove: true },
          { a: 2, b: 'test2' },
          { a: 3, b: 'test3', toremove: 99999999 },
        ],
      };
      const cleanDoc3 = cleanupDocument(['^([^.]+[.])*toremove$'], dirtyDoc2);
      assert.deepEqual(cleanDoc3, {
        a: '123',
        b: 'keep this one',
        c: { d: '123', e: 'keep this one' },
        someArray: [
          { a: 1, b: 'test1' },
          { a: 2, b: 'test2' },
          { a: 3, b: 'test3' },
        ],
      });
    });
  });
});

function createFakeDb() {
  return { any: sinon.stub().resolves([]) };
}

function createFakeSri4node() {
  return {
    debug: () => {},
    error: sinon.spy(),
    utils: { urlToTypeAndKey: (url) => ({ type: '/documents', key: url.split('/').pop() }) },
  };
}

/**
 * sri4node.error only logs its FIRST argument, so the plugin must put everything in one string.
 * This asserts that sri4node.error has been called exactly once, with exactly one argument,
 * and returns that (string) argument.
 *
 * @param {{ error: import('sinon').SinonSpy }} fakeSri4node
 * @returns {string}
 */
function theLoggedError(fakeSri4node) {
  sinon.assert.calledOnce(fakeSri4node.error);
  assert.lengthOf(
    fakeSri4node.error.args[0],
    1,
    'sri4node.error only logs its first argument, so it should be called with a single argument',
  );
  assert.isString(fakeSri4node.error.args[0][0]);
  return fakeSri4node.error.args[0][0];
}

/**
 * Like theLoggedError, but for errors that are logged as ONE object { msg, error }, so that
 * sri4node.error can log the error structured (including its stack and cause).
 *
 * @param {{ error: import('sinon').SinonSpy }} fakeSri4node
 * @returns {{ msg: string, error: any }}
 */
function theLoggedErrorObject(fakeSri4node) {
  sinon.assert.calledOnce(fakeSri4node.error);
  assert.lengthOf(
    fakeSri4node.error.args[0],
    1,
    'sri4node.error only logs its first argument, so it should be called with a single argument',
  );
  const logged = fakeSri4node.error.args[0][0];
  assert.isObject(logged);
  assert.isString(logged.msg);
  return logged;
}

/**
 * @param {import('sinon').SinonStub} consoleLogStub
 * @param {string} text
 */
function logLinesContaining(consoleLogStub, text) {
  return consoleLogStub.args.map((args) => args.join(' ')).filter((line) => line.includes(text));
}

describe('versionsQueue', function () {
  describe('retryDelay', () => {
    it('should double the delay after every retry', () => {
      assert.deepEqual(
        [0, 1, 2, 3, 4].map((attempt) => retryDelay(attempt)),
        [500, 1000, 2000, 4000, 8000],
      );
    });

    it('should never wait longer than 60 seconds between 2 retries', () => {
      assert.equal(retryDelay(6), 32000);
      assert.equal(retryDelay(7), 60000); // would be 64000 without the maximum
      assert.equal(retryDelay(20), 60000); // would be about 6 days without the maximum
      assert.equal(retryDelay(5000), 60000); // would be Infinity without the maximum
    });
  });

  describe('putVersion (with a fake /versions api)', function () {
    this.timeout(10000);

    /** @type {Server} */
    let fakeVersionApiServer;
    let versionApiBase;
    let requestCount = 0;
    let redirectTargetRequestCount = 0;
    /**
     * The handler for the PUT requests, can be changed in every test.
     * @type {(req: import('express').Request, res: import('express').Response, requestNumber: number) => void}
     */
    let handler;
    const errorBody = 'Version API is temporarily down for maintenance';
    const defaultSettings = { ...versionsQueueSettings };
    const versionApiDoc = {
      key: 'abc-123',
      resource: '/documents/1',
      timestamp: '2024-03-27T13:35:16.651Z',
      document: { key: 1 },
    };

    before(async () => {
      const app = express();
      app.put('/versions/:key', (req, res) => {
        requestCount += 1;
        handler(req, res, requestCount);
      });
      // what the oauth valve redirects unauthenticated requests to (only GET is supported there,
      // so following the redirect of a PUT results in a 404 'Cannot PUT /versions/<key>/oauth')
      app.all('/versions/:key/oauth', (req, res) => {
        redirectTargetRequestCount += 1;
        res
          .status(404)
          .type('text/html')
          .send(
            `<!DOCTYPE html><html><body><pre>Cannot ${req.method} ${req.path}</pre></body></html>`,
          );
      });
      fakeVersionApiServer = await new Promise((resolve) => {
        const server = app.listen(0, () => resolve(server));
      });
      versionApiBase = `http://localhost:${fakeVersionApiServer.address().port}`;
    });

    after(() => {
      fakeVersionApiServer.closeAllConnections();
      fakeVersionApiServer.close();
    });

    beforeEach(() => {
      requestCount = 0;
      redirectTargetRequestCount = 0;
      handler = (req, res) => res.status(201).json({ key: req.params.key });
    });

    afterEach(() => {
      sinon.restore();
      Object.assign(versionsQueueSettings, defaultSettings);
      // make sure no stalled responses are left behind
      fakeVersionApiServer.closeAllConnections();
    });

    it('should log the (awaited) response body when retrying after a 5xx error', async () => {
      handler = (req, res, requestNumber) =>
        requestNumber === 1
          ? res.status(503).type('text/plain').send(errorBody)
          : res.status(201).json({ key: req.params.key });
      const consoleLogStub = sinon.stub(console, 'log');
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const retryLogLines = logLinesContaining(consoleLogStub, '[sri-audit] retrying');
      consoleLogStub.restore();

      assert.equal(requestCount, 2, 'expected one failed request and one successful retry');
      assert.lengthOf(retryLogLines, 1);
      assert.include(retryLogLines[0], `response status 503 Service Unavailable: ${errorBody}`);
      assert.notInclude(retryLogLines[0], '[object Promise]');
      sinon.assert.notCalled(fakeSri4node.error);
      sinon.assert.calledWith(fakeDb.any, 'DELETE FROM "versionsQueue" WHERE key = $1', 'abc-123');
    });

    it('should truncate very long response bodies in the retry log', async () => {
      versionsQueueSettings.logBodyMaxBytes = 100;
      handler = (req, res, requestNumber) =>
        requestNumber === 1
          ? res.status(503).type('text/plain').send('x'.repeat(100_000))
          : res.status(201).json({ key: req.params.key });
      const consoleLogStub = sinon.stub(console, 'log');

      await putVersion(createFakeSri4node(), { versionApiBase }, createFakeDb(), versionApiDoc);

      const retryLogLines = logLinesContaining(consoleLogStub, '[sri-audit] retrying');
      consoleLogStub.restore();

      assert.lengthOf(retryLogLines, 1);
      assert.include(retryLogLines[0], '... (truncated)');
      assert.isBelow(retryLogLines[0].length, 500);
    });

    it('should not hang when a 5xx response body stalls while retrying', async () => {
      versionsQueueSettings.bodyReadTimeoutMs = 200;
      handler = (req, res, requestNumber) => {
        if (requestNumber === 1) {
          // send the headers and part of the body, but never finish the response
          res.status(502).type('text/plain');
          res.write('partial body');
        } else {
          res.status(201).json({ key: req.params.key });
        }
      };
      const consoleLogStub = sinon.stub(console, 'log');
      const fakeDb = createFakeDb();

      await putVersion(createFakeSri4node(), { versionApiBase }, fakeDb, versionApiDoc);

      const retryLogLines = logLinesContaining(consoleLogStub, '[sri-audit] retrying');
      consoleLogStub.restore();

      assert.equal(requestCount, 2);
      assert.lengthOf(retryLogLines, 1);
      assert.include(retryLogLines[0], 'response status 502');
      assert.include(retryLogLines[0], 'could not read response body: timeout after 200ms');
      sinon.assert.calledOnce(fakeDb.any);
    });

    it('should not hang when the body of a 4xx response stalls', async () => {
      versionsQueueSettings.bodyReadTimeoutMs = 200;
      handler = (_req, res) => {
        res.status(400).type('application/json');
        res.write('{"errors": [');
      };
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const loggedError = theLoggedError(fakeSri4node);
      // the real status code should be logged, not the catch-all error
      assert.include(loggedError, 'failed with status code: 400');
      assert.notInclude(loggedError, 'failed to send version');
      assert.include(loggedError, 'could not read response body: timeout after 200ms');
      sinon.assert.notCalled(fakeDb.any);
    });

    it('should remove the version from the queue on success, even if the response body stalls', async () => {
      versionsQueueSettings.bodyReadTimeoutMs = 200;
      handler = (_req, res) => {
        res.status(201).type('application/json');
        res.write('{"key": ');
      };
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      sinon.assert.notCalled(fakeSri4node.error);
      sinon.assert.calledWith(fakeDb.any, 'DELETE FROM "versionsQueue" WHERE key = $1', 'abc-123');
    });

    ['application/json', 'Application/JSON; charset=UTF-8', 'application/problem+json'].forEach(
      (contentType) => {
        it(`should detect 'same.version' when the content-type is '${contentType}'`, async () => {
          handler = (_req, res) => {
            res.statusCode = 409;
            // use setHeader + end, so express does not add a charset
            res.setHeader('Content-Type', contentType);
            res.end(JSON.stringify({ errors: [{ code: 'same.version' }] }));
          };
          const fakeSri4node = createFakeSri4node();
          const fakeDb = createFakeDb();

          await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

          sinon.assert.notCalled(fakeSri4node.error);
          sinon.assert.calledWith(
            fakeDb.any,
            'DELETE FROM "versionsQueue" WHERE key = $1',
            'abc-123',
          );
        });
      },
    );

    [
      ['errors is an object instead of an array', { errors: { code: 'same.version' } }],
      ['errors contains null', { errors: [null] }],
      ['errors contains a string', { errors: ['something went wrong'] }],
    ].forEach(([description, responseBody]) => {
      it(`should log the real error (not the catch-all error) when ${description}`, async () => {
        handler = (_req, res) => res.status(409).json(responseBody);
        const fakeSri4node = createFakeSri4node();
        const fakeDb = createFakeDb();

        await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

        assert.include(theLoggedError(fakeSri4node), 'failed with status code: 409');
        sinon.assert.notCalled(fakeDb.any);
      });
    });

    it("should still detect 'same.version' when errors also contains null entries", async () => {
      handler = (_req, res) => res.status(409).json({ errors: [null, { code: 'same.version' }] });
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      sinon.assert.notCalled(fakeSri4node.error);
      sinon.assert.calledWith(fakeDb.any, 'DELETE FROM "versionsQueue" WHERE key = $1', 'abc-123');
    });

    it('should log the errors of a 4xx response and keep the version in the queue', async () => {
      handler = (_req, res) => res.status(400).json({ errors: [{ code: 'invalid.document' }] });
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const loggedError = theLoggedError(fakeSri4node);
      assert.include(loggedError, 'failed with status code: 400');
      assert.include(loggedError, 'invalid.document');
      sinon.assert.notCalled(fakeDb.any);
    });

    it('should log (a truncated version of) a non-json error body', async () => {
      versionsQueueSettings.logBodyMaxBytes = 100;
      handler = (_req, res) =>
        res
          .status(404)
          .type('text/html')
          .send('<html>' + 'x'.repeat(10_000));
      const fakeSri4node = createFakeSri4node();

      await putVersion(fakeSri4node, { versionApiBase }, createFakeDb(), versionApiDoc);

      const loggedError = theLoggedError(fakeSri4node);
      assert.include(loggedError, 'failed with status code: 404');
      assert.include(loggedError, '<html>');
      assert.include(loggedError, '... (truncated)');
      assert.isBelow(loggedError.length, 300);
    });

    it('should log the full (html) body of a 404, like express returns for an unknown route', async () => {
      handler = (req, res) =>
        res
          .status(404)
          .type('text/html')
          .send(
            `<!DOCTYPE html><html><body><pre>Cannot PUT ${req.originalUrl}</pre></body></html>`,
          );
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const loggedError = theLoggedError(fakeSri4node);
      assert.include(loggedError, 'failed with status code: 404');
      assert.include(loggedError, 'Cannot PUT /versions/abc-123');
      sinon.assert.notCalled(fakeDb.any);
    });

    it('should log a 4xx with an empty body without failing', async () => {
      handler = (_req, res) => res.status(404).end();
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const loggedError = theLoggedError(fakeSri4node);
      assert.include(loggedError, 'failed with status code: 404: <empty body>');
      assert.notInclude(loggedError, 'redirected', 'there was no redirect');
      assert.notInclude(loggedError, 'failed to send version');
      sinon.assert.notCalled(fakeDb.any);
    });

    it('should log the body of the 404 when a redirect (e.g. to an oauth login page) is followed', async () => {
      handler = (req, res) => res.redirect(302, `/versions/${req.params.key}/oauth?state=xyz`);
      const fakeSri4node = createFakeSri4node();
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      assert.equal(redirectTargetRequestCount, 1, 'the redirect should have been followed');
      const loggedError = theLoggedError(fakeSri4node);
      assert.include(loggedError, 'failed with status code: 404');
      assert.include(
        loggedError,
        `after being redirected to ${versionApiBase}/versions/abc-123/oauth,`,
      );
      assert.notInclude(loggedError, 'state=xyz', 'the query string should not be logged');
      assert.include(loggedError, 'Cannot PUT /versions/abc-123/oauth');
      // the version must stay in the queue, so it can be sent again later
      sinon.assert.notCalled(fakeDb.any);
    });

    it("should not claim that sending failed when only removing the version from the queue fails (after a 'same.version')", async () => {
      handler = (_req, res) => res.status(409).json({ errors: [{ code: 'same.version' }] });
      const fakeSri4node = createFakeSri4node();
      const fakeDb = { any: sinon.stub().rejects(new Error('db hiccup')) };

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const { msg, error } = theLoggedErrorObject(fakeSri4node);
      assert.include(msg, 'was sent to the /versions Api, but could not be removed');
      assert.notInclude(msg, 'failed to send version');
      assert.equal(error.message, 'db hiccup');
    });

    it('should not claim that sending failed when only removing the version from the queue fails (after a 201)', async () => {
      const fakeSri4node = createFakeSri4node();
      const fakeDb = { any: sinon.stub().rejects(new Error('db hiccup')) };

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      assert.equal(requestCount, 1);
      const { msg, error } = theLoggedErrorObject(fakeSri4node);
      assert.include(
        msg,
        'version with key abc-123 was sent to the /versions Api, but could not be removed from the versionsQueue',
      );
      assert.notInclude(msg, 'Could not connect');
      assert.notInclude(msg, 'failed to send version');
      assert.equal(error.message, 'db hiccup');
    });

    it('should log the error (as an object, together with the message) when sending the version throws an unexpected error', async () => {
      // network errors are retried forever (see retryOn), so trigger the catch-all in another way
      const fakeSri4node = createFakeSri4node();
      fakeSri4node.utils.urlToTypeAndKey = () => {
        throw new Error('unexpected failure in urlToTypeAndKey');
      };
      const fakeDb = createFakeDb();

      await putVersion(fakeSri4node, { versionApiBase }, fakeDb, versionApiDoc);

      const { msg, error } = theLoggedErrorObject(fakeSri4node);
      assert.include(msg, 'failed to send version with key abc-123 to the /versions Api');
      assert.notInclude(msg, 'Could not connect');
      assert.instanceOf(error, Error);
      assert.equal(error.message, 'unexpected failure in urlToTypeAndKey');
      assert.equal(requestCount, 0);
      sinon.assert.notCalled(fakeDb.any);
    });
  });

  describe('runJob', function () {
    it('should log the error (as an object, together with the message) when the job cannot be loaded from the db', async () => {
      const fakeSri4node = createFakeSri4node();
      const fakeDb = { oneOrNone: sinon.stub().rejects(new Error('Connection terminated')) };

      await runJob(fakeSri4node, {}, fakeDb, 'abc-123');

      const { msg, error } = theLoggedErrorObject(fakeSri4node);
      assert.include(msg, 'failed to handle job abc-123');
      assert.instanceOf(error, Error);
      assert.equal(error.message, 'Connection terminated');
    });

    it('should not log an error when the job is not in the queue anymore (already handled)', async () => {
      const fakeSri4node = createFakeSri4node();
      const fakeDb = { oneOrNone: sinon.stub().resolves(null) };

      await runJob(fakeSri4node, {}, fakeDb, 'abc-123');

      sinon.assert.notCalled(fakeSri4node.error);
    });

    it('should log something useful when the rejection is not an Error object', async () => {
      const fakeSri4node = createFakeSri4node();
      const fakeDb = { oneOrNone: sinon.stub().callsFake(() => Promise.reject('some string')) };

      await runJob(fakeSri4node, {}, fakeDb, 'abc-123');

      const { msg, error } = theLoggedErrorObject(fakeSri4node);
      assert.include(msg, 'failed to handle job abc-123');
      assert.equal(error, 'some string');
    });

    it("should (with the real sri4node.error) log the error's message, stack and cause", async () => {
      const consoleErrorStub = sinon.stub(console, 'error');
      try {
        const fakeSri4node = { ...createFakeSri4node(), error: sri4node.error };
        const fakeDb = {
          oneOrNone: sinon
            .stub()
            .rejects(new TypeError('fetch failed', { cause: new Error('connect ECONNRESET') })),
        };

        await runJob(fakeSri4node, {}, fakeDb, 'abc-123');

        sinon.assert.calledOnce(consoleErrorStub);
        const logged = consoleErrorStub.args[0].join(' ');
        assert.include(logged, 'failed to handle job abc-123');
        assert.include(logged, 'fetch failed');
        assert.include(logged, '    at ', 'the stack should be logged');
        assert.include(logged, 'connect ECONNRESET', 'the cause should be logged');
      } finally {
        consoleErrorStub.restore();
      }
    });
  });
});

/**
 * We want to make sure that both module types will behave exactly the same,
 * so we'll run the same tests for both module types.
 *
 * @param {*} pluginModule the loaded module, either the ESM module or the CJS module!
 * @param {'CJS' | 'ESM'} moduleType
 */
function runTests(pluginModule, moduleType) {
  const { sri4NodeAuditBroadcastPluginFactory } = pluginModule;

  describe(`======== Testing ${moduleType} module ========`, () => {
    // then test the integration of the plugin into an actual sri4node server
    describe('Integration tests', () => {
      /** @type {import('sri4node').TSriServerInstance} */
      let sri4nodeServerInstance;
      /** @type {ReturnType<typeof Bun.serve>} */
      let httpServer;

      /** @type {import('sri4node').TPluginConfig} */
      let plugin; // so we can cleanup afterwards

      /** these are the docs (as an array of tuples) that will be inserted into the database at api startup
       * It should be translated to a json object with properties 'key', 'title' and 'src'
       * @type {Array<[number, string, string]>}
       */
      const docs = [1, 2, 3, 4, 5].map((i) => [i, `Document ${i}`, `This is document ${i}`]);
      /**
       * @param {[number, string, string]} docTuple containing key, title and src
       * @returns
       */
      function docTupleToObject(docTuple) {
        return {
          key: docTuple[0],
          title: docTuple[1],
          src: docTuple[2],
        };
      }

      before(async () => {
        const app = new Hono({ strict: false });
        /**
         * @type {import('../js').TSri4NodeAuditBroadcastPluginConfig}
         */
        const pluginConfig = {
          versionApiBase: 'http://localhost:3000',
          component: 'test',
          headers: [],
          omitProperties: {
            '/documents': ['longSrc', '\\$\\$something'],
          },
        };

        /** @type {import('sri4node').TSriConfig} */
        const sriConfig = {
          // logdebug: {
          //   channels: 'all',
          // },
          resources: [
            {
              type: '/documents',
              metaType: 'DOCUMENT',
              schema: {
                type: 'object',
                properties: {
                  key: {
                    type: 'number',
                  },
                  title: {
                    type: 'string',
                  },
                  src: {
                    type: 'string',
                  },
                  // additionalProperties: false,
                },
                required: ['key', 'title'],
                // additionalProperties: false,
              },
              map: {
                key: {
                  column: 'key',
                },
                title: {
                  column: 'title',
                },
                src: {
                  column: 'src',
                },
              },
            },
          ],
          databaseConnectionParameters: {
            host: 'localhost',
            port: 25437,
            database: 'postgres',
            user: 'postgres',
            password: 'postgres',
            schema: 'public',
          },
          startUp: [
            async (db, _pgp) => {
              // make sure we have a table for storing our documents
              await db.none(
                `CREATE TABLE IF NOT EXISTS documents (
                  key INTEGER PRIMARY KEY,
                  title TEXT,
                  src TEXT,
                  "$$meta.created" timestamp with time zone DEFAULT now() NOT NULL,
                  "$$meta.modified" timestamp with time zone DEFAULT now() NOT NULL,
                  "$$meta.deleted" boolean DEFAULT false NOT NULL
                )`,
              );

              // make sure the table is empty (so the tests can always start from a clean slate)
              await db.none('DELETE FROM documents');

              // now insert a few documents
              const insertSql = `INSERT INTO documents (key, title, src)
              VALUES ${docs
                .map((d, i) => `(${d.map((f, j) => `\$${i * 3 + j + 1}`).join(',')})`)
                .join(',')}`;
              await db.none(insertSql, docs.flat());
            },
          ],
          plugins: [sri4NodeAuditBroadcastPluginFactory(pluginConfig, sri4node)],
        };

        // setup the sri4node server
        sri4nodeServerInstance = await sri4node.configure(sri4node.honoAdapter(app), sriConfig);
        // start listening (idleTimeout 0: no timeout)
        httpServer = Bun.serve({ port: 8642, fetch: app.fetch, idleTimeout: 0 });

        plugin = sriConfig.plugins[0];
      });

      after(async () => {
        try {
          await httpServer.stop(true);
        } catch (e) {
          console.error('Error while closing http server:', e);
        }

        // necessary as long as sri4node does not implement the mechanism for calling close on every plugin automatically
        // try {
        //   plugin.close();
        // } catch (e) {
        //   console.error('Error while closing plugin:', e);
        // }

        try {
          await sri4nodeServerInstance.close();
        } catch (e) {
          console.error('Error while closing sri4node server instance:', e);
        }
      });

      describe('Tests while the version api is not running', () => {
        it('api should return a resource', async () => {
          const apiResp = await fetchAndCheck('http://localhost:8642/documents/1');
          const respWithoutMeta = { ...apiResp };
          delete respWithoutMeta['$$meta'];
          assert.deepEqual(respWithoutMeta, docTupleToObject(docs[0]));
        });

        it('api should add a cleaned record to versionsQueue after UPDATE', async () => {
          const apiGetBody = await fetchAndCheck('http://localhost:8642/documents/1');

          // now put an updated version of this resource
          const docToPut = {
            ...apiGetBody,
            title: apiGetBody.title + ' [Updated]',
            // these should be removed
            longSrc: 'remove this',
            $$something: 'remove this as well',
          };
          /** same doc but without a few properties */
          const docToVersionsApi = { ...docToPut };
          delete docToVersionsApi['longSrc'];
          delete docToVersionsApi['$$something'];

          const apiPutBody = await fetchAndCheck('http://localhost:8642/documents/1', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(docToPut),
          });

          const dbResp = await sri4nodeServerInstance.db.one(
            'SELECT count(*) FROM "versionsQueue"',
          );
          assert.equal(dbResp.count, 1);
          const versionDocumentFromVersionsQueueTable = (
            await sri4nodeServerInstance.db.one('SELECT document FROM "versionsQueue"')
          ).document;

          assert.deepEqual(versionDocumentFromVersionsQueueTable.document, docToVersionsApi);
        });
      });

      describe('Tests while the version api is running', () => {
        /** @type {Server} */
        let versionApiServer;
        before(async () => {
          console.log('                                 Starting version api server...');
          versionApiServer = await startVersionApiServer();
          await sleep(1000); // give the version api server some time to start and to empty the versionsQueue
        });
        after(async () => {
          console.log('                                 Stopping version api server...');
          versionApiServer.close();
        });

        it('versionsQueue should be empty by now', async () => {
          const dbResp = await sri4nodeServerInstance.db.one(
            'SELECT count(*) FROM "versionsQueue"',
          );
          assert.equal(dbResp.count, 0);
        });

        it('versionsQueue should contain a cleaned object', async () => {
          versionApiPutHandlerSpy.resetHistory();

          const docToPut = {
            ...docTupleToObject(docs[0]),
            title: docs[0][1] + ' [Updated again]',
            // these should be removed
            longSrc: 'remove this',
            $$something: 'remove this as well',
          };
          /** same doc but without a few properties */
          const docToVersionsApi = { ...docToPut };
          delete docToVersionsApi['longSrc'];
          delete docToVersionsApi['$$something'];

          const apiPutResp = await fetchAndCheck('http://localhost:8642/documents/1', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(docToPut),
          });
          await sleep(200); // allow the versionsQueueu to be emptied
          // const dbResp = await sri4nodeServerInstance.db.one('SELECT count(*) FROM "versionsQueue"');
          // assert.equal(dbResp.count, 0);

          // versionApiPutHandlerSpy.calledOnce();
          // get req body from spy
          sinon.assert.calledOnce(versionApiPutHandlerSpy);
          const reqBody = versionApiPutHandlerSpy.args[0][0].body;
          assert.deepEqual(reqBody.document, docToVersionsApi);
          // console.log(JSON.stringify(reqBody, null, 2));
        });

        it('if versionsQueue table contains a dirty object, a cleaned object should be sent to /versions api', async () => {
          versionApiPutHandlerSpy.resetHistory();

          const docToPut = {
            ...docTupleToObject(docs[0]),
            title: docs[0][1] + ' [Updated again]',
            // these should be removed
            longSrc: 'remove this',
            $$something: 'remove this as well',
          };
          /** same doc but without a few properties */
          const docToVersionsApi = { ...docToPut };
          delete docToVersionsApi['longSrc'];
          delete docToVersionsApi['$$something'];

          const versionsQueueDocument = {
            key: '09c72f65-fcce-4601-bb0b-c71dc45b9258',
            type: '/documents',
            person: '',
            document: docToPut,
            resource: '/documents/1',
            component: 'test',
            operation: 'UPDATE',
            timestamp: '2024-03-27T13:35:16.651Z',
          };

          // insert a 'dirty' document into the versionsQueue
          sri4nodeServerInstance.db.none('INSERT INTO "versionsQueue" VALUES ($1, $2)', [
            versionsQueueDocument.key,
            versionsQueueDocument,
          ]);
          await sleep(200); // allow the versionsQueueu to be emptied
          // const dbResp = await sri4nodeServerInstance.db.one('SELECT count(*) FROM "versionsQueue"');
          // assert.equal(dbResp.count, 0);

          // versionApiPutHandlerSpy.calledOnce();
          // get req body from spy
          sinon.assert.calledOnce(versionApiPutHandlerSpy);
          const reqBody = versionApiPutHandlerSpy.args[0][0].body;
          assert.deepEqual(reqBody.document, docToVersionsApi);
        });
      });
    });
  });
}

if (process.env.SKIP_INTEGRATION_TESTS !== 'true') {
  // Actually define the tests to be run for both module types here
  runTests(auditPluginCJS, 'CJS');
  runTests(auditPluginESM, 'ESM');
}

import {
  getCacheMode,
  gitHubCacheServiceProblem,
  isCacheReadable,
  isCacheWritable,
  isGitHubCacheServiceAvailable,
} from '../../../src/core/cacheMode';
import { setEnv } from '../../support/tempTree';

describe('cacheMode', () => {
  let restoreEnv: () => void = () => {};

  afterEach(() => {
    restoreEnv();
  });

  it.each([
    [undefined, ''],
    ['', ''],
    ['read', 'read'],
    ['  Write-Only \n', 'write-only'],
    ['NONE', 'none'],
  ])('reads ACTIONS_CACHE_MODE %p as %p', (value, expected) => {
    restoreEnv = setEnv({ ACTIONS_CACHE_MODE: value });
    expect(getCacheMode()).toBe(expected);
  });

  it.each([
    ['', true, true],
    ['write', true, true],
    ['read', true, false],
    ['write-only', false, true],
    ['none', false, false],
    ['readonly', true, true],
    ['off', true, true],
  ])('mode %p is readable %p and writable %p', (mode, readable, writable) => {
    expect(isCacheReadable(mode)).toBe(readable);
    expect(isCacheWritable(mode)).toBe(writable);
  });

  describe('gitHubCacheServiceProblem', () => {
    it('reports no problem when the v1 cache URL is set', () => {
      const env = { ACTIONS_CACHE_URL: 'https://cache.example/' };
      expect(gitHubCacheServiceProblem(env)).toBeUndefined();
      expect(isGitHubCacheServiceAvailable(env)).toBe(true);
    });

    it('names ACTIONS_CACHE_URL and service v1 when nothing is set', () => {
      const message = gitHubCacheServiceProblem({});
      expect(message).toContain('ACTIONS_CACHE_URL is not set (cache service v1)');
      expect(isGitHubCacheServiceAvailable({})).toBe(false);
    });

    it('uses the v2 results URL on github.com when ACTIONS_CACHE_SERVICE_V2 is set', () => {
      const v2 = { ACTIONS_CACHE_SERVICE_V2: 'true', GITHUB_SERVER_URL: 'https://github.com' };
      expect(gitHubCacheServiceProblem(v2)).toContain(
        'ACTIONS_RESULTS_URL is not set (cache service v2)'
      );
      expect(gitHubCacheServiceProblem({ ...v2, ACTIONS_RESULTS_URL: 'https://r.example' })).toBe(
        undefined
      );
      // The v1 URL does not satisfy a v2 lookup.
      expect(
        gitHubCacheServiceProblem({ ...v2, ACTIONS_CACHE_URL: 'https://c.example' })
      ).toContain('ACTIONS_RESULTS_URL');
    });

    it.each(['https://octo.ghe.com', 'http://runner.localhost:8080'])(
      'keeps v2 for the hosted server %s',
      (url) => {
        const env = { ACTIONS_CACHE_SERVICE_V2: '1', GITHUB_SERVER_URL: url };
        expect(gitHubCacheServiceProblem(env)).toContain('(cache service v2)');
      }
    );

    it('falls back to v1 on GHES even when ACTIONS_CACHE_SERVICE_V2 is set', () => {
      const env = {
        ACTIONS_CACHE_SERVICE_V2: 'true',
        GITHUB_SERVER_URL: 'https://ghes.corp.example',
        ACTIONS_CACHE_URL: 'https://cache.corp.example',
      };
      expect(gitHubCacheServiceProblem(env)).toBeUndefined();
      expect(gitHubCacheServiceProblem({ ...env, ACTIONS_CACHE_URL: '' })).toContain(
        'ACTIONS_CACHE_URL is not set (cache service v1)'
      );
    });

    it('reports v1 when GITHUB_SERVER_URL is not a valid URL', () => {
      const env = { ACTIONS_CACHE_SERVICE_V2: 'true', GITHUB_SERVER_URL: 'not a url' };
      expect(gitHubCacheServiceProblem(env)).toContain('ACTIONS_CACHE_URL is not set');
    });

    it('reads process.env by default', () => {
      restoreEnv = setEnv({
        ACTIONS_CACHE_URL: 'https://cache.example/',
        ACTIONS_CACHE_SERVICE_V2: undefined,
      });
      expect(isGitHubCacheServiceAvailable()).toBe(true);
    });
  });
});

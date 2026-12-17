import { jest } from '@jest/globals';
import { State } from '../../src/constants';

const store = new Map<string, string>();
const mockSaveState = jest.fn<(key: string, value: string) => void>((key, value) => {
  store.set(key, value);
});

jest.unstable_mockModule('@actions/core', () => ({
  getState: (key: string) => store.get(key) ?? '',
  saveState: mockSaveState,
}));

const { StateProvider, NullStateProvider } = await import('../../src/state');

describe('StateProvider', () => {
  beforeEach(() => {
    store.clear();
    jest.clearAllMocks();
  });

  it('writes state through core.saveState and reads it back through core.getState', () => {
    const provider = new StateProvider();
    provider.setState('k', 'v');
    expect(mockSaveState).toHaveBeenCalledWith('k', 'v');
    expect(provider.getState('k')).toBe('v');
    expect(provider.getState('missing')).toBe('');
  });

  it('reads the matched key from the cache-matched-key state', () => {
    const provider = new StateProvider();
    expect(provider.getCacheState()).toBe('');
    provider.setState(State.CacheMatchedKey, 'Linux-npm-abc');
    expect(provider.getCacheState()).toBe('Linux-npm-abc');
  });
});

describe('NullStateProvider', () => {
  it('keeps state in memory and does not touch core', () => {
    const provider = new NullStateProvider();
    provider.setState('k', 'v');
    expect(provider.getState('k')).toBe('v');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('returns an empty string for a key that was never set', () => {
    expect(new NullStateProvider().getState('missing')).toBe('');
  });

  it('keeps the instances apart', () => {
    const first = new NullStateProvider();
    const second = new NullStateProvider();
    first.setState(State.CacheMatchedKey, 'k1');
    expect(first.getCacheState()).toBe('k1');
    expect(second.getCacheState()).toBe('');
  });
});

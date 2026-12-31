// A jest transformer that removes the types with esbuild. It is faster than ts-jest and, as ts-jest
// did with `isolatedModules`, it does not check types: `npm run typecheck` does that.
import { createHash } from 'node:crypto';
import { transformSync, version } from 'esbuild';

const options = { loader: 'ts', format: 'esm', target: 'es2022', sourcemap: 'inline' };
const salt = JSON.stringify([version, options]);

export default {
  process: (source, file) => ({
    code: transformSync(source, { ...options, sourcefile: file }).code,
  }),
  getCacheKey: (source, file) =>
    createHash('sha256').update([salt, file, source].join('\0')).digest('hex'),
};

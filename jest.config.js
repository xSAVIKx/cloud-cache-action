/** @type {import('jest').Config} */
export default {
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  transform: { '^.+\\.tsx?$': '<rootDir>/tests/support/esbuildTransform.mjs' },
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transformIgnorePatterns: ['node_modules/(?!(@actions)/)'],
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.d.ts', '!src/index.ts', '!src/main.ts'],
  coverageDirectory: 'coverage',
  verbose: true,
  clearMocks: true,
  moduleFileExtensions: ['ts', 'js', 'json', 'node'],
};

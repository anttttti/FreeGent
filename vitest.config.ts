import { defineConfig } from 'vitest/config';

process.env.NODE_ENV = 'test';   // vitest 4 reads NODE_ENV at config load; containers/CI wrappers may set it to something else

export default defineConfig({
    test: {
        globals:     true,
        testTimeout: 30_000,   // a test's first dynamic import of a large module (agent-core, config) can pass 5 s while a full run loads every core
        environment: 'jsdom',
        setupFiles:  ['./tests/setup.js'],
        include:     ['tests/**/*.{test,spec}.{js,ts}'],
        exclude:     ['.claude/**', 'node_modules/**', 'tmp/**'],
    },
});

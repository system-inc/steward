import { defineConfig } from 'vitest/config';

// Every test is hermetic: it reads only this repository and its own temporary directory, and starts no outside
// program, so the suite runs the same on any machine.
export default defineConfig({
    test: {
        include: ['tests/**/*.test.ts'],
    },
});

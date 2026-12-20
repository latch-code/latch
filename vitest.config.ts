import { latchEnv } from '@latch-code/host/env'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

const browserPath = latchEnv(process.env, 'BROWSER_PATH')
// Manual *.live.test.ts suites (require real external CLIs/models) and the opt-in v9 perf harness always skip in CI;
// excluding them at project level prevents Vitest from transforming and spawning workers for 38 all-skipped files.
const ciLiveExclude = process.env.CI ? ['**/*.live.test.ts'] : []
const ciUiExclude = process.env.CI ? ['packages/ui/test/v9-performance.test.tsx'] : []

// The UI files that emulate a touch screen. Turning touch emulation off gives a page back the machine's own pointer, and
// a headless Chrome on a machine without one (Linux CI) then never matches `(hover: hover)` again; so these files get a
// browser of their own and the rest keep the mouse Playwright starts Chrome with. `onTouchScreen` refuses elsewhere.
const TOUCH_FILES = ['button', 'fields', 'menu', 'kit-touch'].map(name => `packages/ui/test/${name}.test.tsx`)

// One project per workspace project that has unit tests; `pnpm test --project <name>` runs one. Each inline project
// takes the shared options (`extends: true`), and they share one Vite server. Tests run with the repository root as the
// working directory, so paths such as dist/web and node_modules/.bin resolve from it in every project.
export default defineConfig({
  test: {
    testTimeout: 15_000,
    projects: [
      { extends: true, test: { name: 'latch', include: ['tests/**/*.test.ts'] } },
      ...['link-wire', 'link-client'].map(name => ({
        extends: true as const,
        test: {
          name: `@latch-code/${name}`,
          include: [`packages/${name}/test/**/*.test.ts`],
          ...(name === 'link-client' ? { globalSetup: ['scripts/native-test-setup.ts'] } : {}),
        },
      })),
      {
        extends: true,
        test: { name: '@latch-code/relay', include: ['apps/relay/test/**/*.test.ts'], globalSetup: ['scripts/native-test-setup.ts'] },
      },
      { extends: true, test: { name: '@latch-code/relay-edge', include: ['apps/relay-edge/test/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: '@latch-code/host',
          include: ['apps/host/test/**/*.test.ts'],
          exclude: ['apps/host/test/native-swift.test.ts', 'apps/host/test/native-android.test.ts', ...ciLiveExclude],
          globalSetup: ['scripts/native-test-setup.ts'],
        },
      },
      // Its own project because Vitest runs a project's global setup only when one of its files is selected, so other Host
      // runs do not compile the Swift fixture.
      {
        extends: true,
        test: {
          name: '@latch-code/host-swift',
          include: ['apps/host/test/native-swift.test.ts'],
          globalSetup: ['scripts/native-test-setup.ts', 'apps/host/test/helpers/swift-fixture-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: '@latch-code/host-android',
          include: ['apps/host/test/native-android.test.ts'],
          globalSetup: ['scripts/native-test-setup.ts', 'apps/host/test/helpers/android-fixture-setup.ts'],
        },
      },
      { extends: true, test: { name: '@latch-code/web', include: ['apps/web/test/**/*.test.ts'] } },
      // Builds the website once into a temporary directory and checks the output.
      { extends: true, test: { name: '@latch-code/site', include: ['apps/site/test/**/*.test.ts'] } },
      { extends: true, test: { name: '@latch-code/app-sdk', include: ['packages/app-sdk/test/**/*.test.ts'] } },
      { extends: true, test: { name: '@latch-code/desktop', include: ['apps/desktop/test/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: '@latch-code/harness-acp',
          include: ['packages/harness-acp/test/**/*.test.ts'],
          exclude: ciLiveExclude,
        },
      },
      // The design system's tests run in a real browser (Vitest browser mode, Playwright only as the driver): Chrome at
      // LATCH_BROWSER_PATH when it is set, as in the e2e tests, otherwise Playwright's own Chromium.
      {
        extends: true,
        // The dependency scan starts from the test files, so everything they import is prebundled before the first
        // test and Vite never reloads the page in the middle of a run.
        // This direct import belongs to the UI workspace, not the repository root's dependencies.
        optimizeDeps: { entries: ['packages/ui/test/**/*.test.{ts,tsx}'], include: ['./packages/ui/node_modules/react-dom'] },
        test: {
          name: '@latch-code/ui',
          include: ['packages/ui/test/**/*.test.{ts,tsx}'],
          setupFiles: ['packages/ui/test/setup.ts'],
          css: true,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({
              contextOptions: { colorScheme: 'light' },
              launchOptions: browserPath ? { executablePath: browserPath } : {},
            }),
            instances: [
              { browser: 'chromium', name: '@latch-code/ui', exclude: [...TOUCH_FILES, ...ciUiExclude] },
              { browser: 'chromium', name: '@latch-code/ui-touch', include: TOUCH_FILES },
            ],
            viewport: { width: 1280, height: 800 },
            screenshotFailures: false,
          },
        },
      },
    ],
  },
})

export const isTestPath = (path: string) =>
  /(?:^|\/)(?:__tests__|tests?|e2e(?:-tests)?|cypress|playwright)\//i.test(path) ||
  /[._-](?:test|spec)\.[cm]?[jt]sx?$|\.cy\.[^/]+$/i.test(path) ||
  /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(path);

// Snapshots, fixtures, mocks and stories can repeat UI text without being runnable tests.
export const supportPath = (path: string) => isTestPath(path) ||
  /(?:^|\/)(?:specs?|__snapshots__|__fixtures__|fixtures?|__mocks__|mocks|scripts?|docs?)\/|[._-](?:test|spec|e2e)\.\w+$|\.stories\.\w+$|\.(?:snap|mdx?|rst|txt)$/i.test(path);

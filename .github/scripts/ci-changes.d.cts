interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export const NON_CORE_PACKAGES: ReadonlySet<string>;
export const NON_CORE_PACKAGE_DIRS: ReadonlyArray<string>;
export const UNUSED_SERVER_PROVIDER_TESTS: ReadonlyArray<string>;

export function readWorkspace(): Array<WorkspacePackage>;

export function decide(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
  full: boolean,
  options?: { readonly core?: boolean },
): {
  affected: Array<string>;
  outputs: {
    typecheck: boolean;
    typecheck_packages: string;
    build: boolean;
    desktop_launch: boolean;
    test: boolean;
    test_packages: string;
    test_web: boolean;
    test_server: boolean;
    core_server_tests: boolean;
    rust: boolean;
    release_smoke: boolean;
    mobile_native: boolean;
  };
};

export function isStandaloneMacosPath(file: string): boolean;

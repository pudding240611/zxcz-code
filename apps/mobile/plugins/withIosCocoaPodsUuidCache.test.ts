import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compileModsAsync } from "expo/config-plugins";
import { afterEach, describe, expect, it } from "vite-plus/test";

import withIosCocoaPodsUuidCache from "./withIosCocoaPodsUuidCache.cjs";

const projectRoots: string[] = [];

afterEach(() => {
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

async function runPlugin(podfileContent: string) {
  const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cocoapods-uuid-cache-"));
  projectRoots.push(projectRoot);
  const podfilePath = NodePath.join(projectRoot, "ios", "Podfile");
  NodeFS.mkdirSync(NodePath.dirname(podfilePath), { recursive: true });
  NodeFS.writeFileSync(podfilePath, podfileContent, "utf8");

  const config = withIosCocoaPodsUuidCache({
    name: "zxcz Code",
    slug: "zxcz-code",
  });
  await compileModsAsync(config, { projectRoot, platforms: ["ios"] });
  return NodeFS.readFileSync(podfilePath, "utf8");
}

describe("withIosCocoaPodsUuidCache", () => {
  it("injects the zxcz CocoaPods UUID repair snippet once and stays idempotent", async () => {
    const initial =
      "target 'zxczCode' do\n  post_install do |installer|\n    puts 'ok'\n  end\nend\n";
    const patched = await runPlugin(initial);

    expect(patched).toContain(
      "# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration",
    );
    expect(patched).toContain('Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator');
    expect(await runPlugin(patched)).toBe(patched);
  });

  it("migrates legacy marker and log lines in place while preserving custom Ruby lines", async () => {
    const legacy = [
      "target 'zxczCode' do",
      "  post_install do |installer|",
      "# t3code: repair cached CocoaPods UUID allocation before SPM integration",
      "    pods_project = installer.pods_project",
      "    # custom hook added inside the block",
      "    puts 'custom_hook'",
      '    Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"',
      "    puts 'ok'",
      "  end",
      "end",
      "",
    ].join("\n");

    const migrated = await runPlugin(legacy);
    expect(migrated).not.toContain("# t3code:");
    expect(migrated).not.toContain("T3Code:");
    expect(
      migrated.match(
        /# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration/g,
      ),
    ).toHaveLength(1);
    expect(migrated).toContain(
      "    # custom hook added inside the block\n    puts 'custom_hook'\n",
    );
    expect(migrated).toContain(
      '    Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"\n',
    );
    expect(await runPlugin(migrated)).toBe(migrated);
  });

  it("replaces only the generated log line inside the legacy block and leaves matching text outside untouched", async () => {
    const customBefore =
      '  Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)" # user note';
    const legacy = [
      "target 'zxczCode' do",
      customBefore,
      "  post_install do |installer|",
      "# t3code: repair cached CocoaPods UUID allocation before SPM integration",
      "    pods_project = installer.pods_project",
      '    Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"',
      "    puts 'ok'",
      "  end",
      "end",
      "",
    ].join("\n");

    const migrated = await runPlugin(legacy);
    expect(migrated).toContain(`${customBefore}\n`);
    expect(migrated).toContain(
      "# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration\n",
    );
    expect(migrated).toContain(
      '    Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"\n',
    );
    expect(await runPlugin(migrated)).toBe(migrated);
  });

  it("respects 4-space post_install indentation and ignores Ruby comments containing the legacy log line", async () => {
    const commentedLine =
      '      # Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
    const outsideAfterBlock =
      '  Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
    const legacy = [
      "abstract_target 'Shared' do",
      "  target 'zxczCode' do",
      "    post_install do |installer|",
      "    # t3code: repair cached CocoaPods UUID allocation before SPM integration",
      "      pods_project = installer.pods_project",
      commentedLine,
      '      Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"',
      "    end",
      "  end",
      outsideAfterBlock,
      "end",
      "",
    ].join("\n");

    const migrated = await runPlugin(legacy);
    expect(migrated).toContain(
      "    # zxcz-code: repair cached CocoaPods UUID allocation before SPM integration\n",
    );
    expect(migrated).toContain(`${commentedLine}\n`);
    expect(migrated).toContain(
      '      Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"\n',
    );
    expect(migrated).toContain(`${outsideAfterBlock}\n`);
    expect(await runPlugin(migrated)).toBe(migrated);
  });

  it("skips Ruby heredoc bodies containing the legacy log line and end keyword before replacing the executable log statement", async () => {
    const heredocLogLine =
      '      Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
    const legacy = [
      "target 'zxczCode' do",
      "  post_install do |installer|",
      "# t3code: repair cached CocoaPods UUID allocation before SPM integration",
      "    pods_project = installer.pods_project",
      "    custom_banner = <<~EOS",
      heredocLogLine,
      "  end",
      "    EOS",
      '    Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"',
      "    puts custom_banner",
      "  end",
      "end",
      "",
    ].join("\n");

    const migrated = await runPlugin(legacy);
    expect(migrated).toContain(
      "# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration\n",
    );
    expect(migrated).toContain(`    custom_banner = <<~EOS\n${heredocLogLine}\n  end\n    EOS\n`);
    expect(migrated).toContain(
      '    Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"\n',
    );
    expect(await runPlugin(migrated)).toBe(migrated);
  });

  it("handles quoted hyphenated heredoc delimiters and ignores <<~ inside trailing Ruby comments", async () => {
    const heredocLogLine =
      '      Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
    const trailingCommentLine = "    puts 'ready' # note <<~EOS should not open a heredoc";
    const legacy = [
      "target 'zxczCode' do",
      "  post_install do |installer|",
      "# t3code: repair cached CocoaPods UUID allocation before SPM integration",
      "    pods_project = installer.pods_project",
      trailingCommentLine,
      "    custom_banner = <<~'BANNER-TEXT'",
      heredocLogLine,
      "  end",
      "    BANNER-TEXT",
      '    Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"',
      "  end",
      "end",
      "",
    ].join("\n");

    const migrated = await runPlugin(legacy);
    expect(migrated).toContain(
      "# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration\n",
    );
    expect(migrated).toContain(`${trailingCommentLine}\n`);
    expect(migrated).toContain(
      `    custom_banner = <<~'BANNER-TEXT'\n${heredocLogLine}\n  end\n    BANNER-TEXT\n`,
    );
    expect(migrated).toContain(
      '    Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"\n',
    );
    expect(await runPlugin(migrated)).toBe(migrated);
  });
});

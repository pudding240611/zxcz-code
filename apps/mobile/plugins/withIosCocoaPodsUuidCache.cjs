const fs = require("node:fs");
const path = require("node:path");

const { withDangerousMod } = require("expo/config-plugins");

const MARKER = "# zxcz-code: repair cached CocoaPods UUID allocation before SPM integration";
const LEGACY_MARKER = "# t3code: repair cached CocoaPods UUID allocation before SPM integration";
const LOG_LINE =
  'Pod::UI.puts "zxcz Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
const LEGACY_LOG_LINE =
  'Pod::UI.puts "T3Code: reset CocoaPods UUID allocator at #{next_index} (#{existing_uuids.length} existing objects)"';
const UUID_REPAIR = `${MARKER}
    pods_project = installer.pods_project
    existing_uuids = pods_project.objects.map(&:uuid)
    uuid_prefix = pods_project.instance_variable_get(:@uuid_prefix)[0, 6]
    sequential_uuid = /\\A#{Regexp.escape(uuid_prefix)}([0-9A-F]{7})0\\z/
    highest_index = existing_uuids.filter_map do |uuid|
      match = sequential_uuid.match(uuid)
      match && match[1].to_i(16)
    end.max || -1

    # Pod::Project generates sequential UUIDs without collision checks because CocoaPods
    # normally creates the project in this process. EAS can restore Pods.xcodeproj from
    # cache, leaving the allocator behind the loaded objects. React Native's SPM support
    # then reuses an existing UUID and silently corrupts the project graph.
    next_index = highest_index + 1
    pods_project.instance_variable_set(:@generated_uuids, Array.new(next_index))
    pods_project.instance_variable_set(:@available_uuids, [])
    pods_project.generate_available_uuid_list(1_000)
    ${LOG_LINE}
`;

function extractRubyHeredocs(line) {
  const opened = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    // Stop at inline Ruby comments so `# note <<~EOS` never opens a phantom heredoc.
    if (ch === "#") break;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "<" && line[i + 1] === "<" && (i === 0 || /[\s(=,]/.test(line[i - 1]))) {
      let cursor = i + 2;
      let indented = false;
      if (line[cursor] === "-" || line[cursor] === "~") {
        indented = true;
        cursor += 1;
      }
      const next = line[cursor];
      if (next === "'" || next === '"' || next === "`") {
        const quote = next;
        const start = cursor + 1;
        const end = line.indexOf(quote, start);
        if (end > start) {
          opened.push({ indented, delimiter: line.slice(start, end) });
          i = end + 1;
          continue;
        }
      } else {
        const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(cursor));
        if (ident) {
          opened.push({ indented, delimiter: ident[0] });
          i = cursor + ident[0].length;
          continue;
        }
      }
    }
    i += 1;
  }
  return opened;
}

function advanceRubyHeredocs(line, queue) {
  if (queue.length > 0) {
    const active = queue[0];
    const closed = active.indented
      ? line.trimStart() === active.delimiter
      : line === active.delimiter;
    if (closed) queue.shift();
    return true;
  }
  if (!/^\s*#/.test(line)) {
    for (const heredoc of extractRubyHeredocs(line)) queue.push(heredoc);
  }
  return false;
}

function migrateLegacyUuidRepairBlock(podfile) {
  const lines = podfile.split("\n");
  const legacyLineIndex = lines.findIndex((line) => line.trim() === LEGACY_MARKER);
  if (legacyLineIndex === -1) return null;

  // Match the enclosing post_install block's indentation so block boundaries never cross user code.
  let postInstallIndent = null;
  for (let i = legacyLineIndex - 1; i >= 0; i -= 1) {
    const match = /^([ \t]*)post_install\s+do\b/.exec(lines[i]);
    if (match) {
      postInstallIndent = match[1];
      break;
    }
  }
  if (postInstallIndent === null) return null;

  let blockEndIndex = -1;
  const endScanHeredocs = [];
  for (let i = legacyLineIndex + 1; i < lines.length; i += 1) {
    if (advanceRubyHeredocs(lines[i], endScanHeredocs)) continue;
    if (lines[i].startsWith(postInstallIndent)) {
      const rest = lines[i].slice(postInstallIndent.length);
      if (/^end(?:\s|$|#)/.test(rest)) {
        blockEndIndex = i;
        break;
      }
    }
  }
  if (blockEndIndex === -1) return null;

  const nextLines = [...lines];
  nextLines[legacyLineIndex] = nextLines[legacyLineIndex].replace(LEGACY_MARKER, MARKER);
  const bodyHeredocs = [];
  for (let i = legacyLineIndex + 1; i < blockEndIndex; i += 1) {
    if (advanceRubyHeredocs(nextLines[i], bodyHeredocs)) continue;
    if (/^\s*#/.test(nextLines[i])) continue;
    if (nextLines[i].trim() === LEGACY_LOG_LINE) {
      nextLines[i] = nextLines[i].replace(LEGACY_LOG_LINE, LOG_LINE);
      break;
    }
  }
  return nextLines.join("\n");
}

module.exports = function withIosCocoaPodsUuidCache(config) {
  return withDangerousMod(config, [
    "ios",
    (nextConfig) => {
      const podfilePath = path.join(nextConfig.modRequest.platformProjectRoot, "Podfile");
      const podfile = fs.readFileSync(podfilePath, "utf8");

      if (podfile.includes(MARKER)) {
        return nextConfig;
      }

      if (podfile.includes(LEGACY_MARKER)) {
        const migrated = migrateLegacyUuidRepairBlock(podfile);
        if (migrated !== null) {
          fs.writeFileSync(podfilePath, migrated, "utf8");
        }
        return nextConfig;
      }

      const postInstallStart = "post_install do |installer|\n";
      if (!podfile.includes(postInstallStart)) {
        throw new Error("Unable to repair CocoaPods UUID allocation: post_install is missing.");
      }

      fs.writeFileSync(
        podfilePath,
        podfile.replace(postInstallStart, `${postInstallStart}${UUID_REPAIR}`),
        "utf8",
      );
      return nextConfig;
    },
  ]);
};

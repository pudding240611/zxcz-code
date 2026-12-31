import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Theme Gallery & External Theme Management (Settings -> Appearance)

struct ThemeGallerySection: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var prefs: MacPreferences

    @State private var showPasteSheet = false
    @State private var showScanSheet = false
    @State private var showOpenVsxSheet = false
    @State private var importError: String?
    @State private var importSuccessMessage: String?
    @State private var isDropTargeted = false
    @State private var renamingTheme: AppThemeDefinition?
    @State private var renameDraft = ""

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isDark: Bool { colorScheme == .dark }
    private let columns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            // 1. Curated Built-in Themes (9)
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Color Themes")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                        Text("10 curated dark & light palettes calibrated for long-form reading and code.")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textSecondary)
                    }
                    Spacer()
                    Button {
                        exportCurrentTheme()
                    } label: {
                        Label("Export JSON", systemImage: "square.and.arrow.up")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Export current theme as zxcz v1 JSON (compatible with Web)")
                }

                LazyVGrid(columns: columns, spacing: 10) {
                    ForEach(BuiltInThemeCatalog.all) { item in
                        ThemeMiniWireframeCard(
                            definition: item,
                            isDark: isDark,
                            isSelected: prefs.selectedThemeId == item.id,
                            onSelect: {
                                prefs.useThemeDefaultAccent = true
                                prefs.selectTheme(item)
                            }
                        )
                    }
                }
            }
            .padding(14)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
            )

            // 2. External & Custom Themes
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("External & VS Code Themes")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                        Text("Browse Open VSX third-party VS Code theme packs, or import .vsix, VS Code (.json/.jsonc), Zed, zxcz v1, or Ghostty files.")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textSecondary)
                    }
                    Spacer()
                }

                HStack(spacing: 8) {
                    Button {
                        showOpenVsxSheet = true
                    } label: {
                        Label("Browse VS Code Themes…", systemImage: "globe")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(theme.accent)
                    .controlSize(.small)

                    Button {
                        openFileImportPanel()
                    } label: {
                        Label("Import .vsix / File…", systemImage: "doc.badge.plus")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button {
                        showScanSheet = true
                    } label: {
                        Label("Scan Local IDEs…", systemImage: "sparkle.magnifyingglass")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Button {
                        showPasteSheet = true
                    } label: {
                        Label("Paste JSON…", systemImage: "doc.on.clipboard")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                    Spacer()
                }

                if let importError {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.statusDanger)
                        Text(importError)
                            .font(.system(size: 11))
                            .foregroundStyle(theme.statusDangerText)
                        Spacer()
                        Button("Dismiss") { self.importError = nil }
                            .buttonStyle(.plain)
                            .font(.system(size: 10.5))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.statusDanger.opacity(0.12), in: RoundedRectangle(cornerRadius: 7))
                }

                if let importSuccessMessage {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.doneGreen)
                        Text(importSuccessMessage)
                            .font(.system(size: 11))
                            .foregroundStyle(theme.statusRunningText)
                        Spacer()
                        Button("Dismiss") { self.importSuccessMessage = nil }
                            .buttonStyle(.plain)
                            .font(.system(size: 10.5))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.doneGreen.opacity(0.12), in: RoundedRectangle(cornerRadius: 7))
                }

                if prefs.customThemes.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.down.doc")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textTertiary)
                        Text("Drop a VS Code .vsix package, .json/.jsonc, Zed, zxcz v1, or Ghostty theme file here — or browse Open VSX directly.")
                            .font(.system(size: 11.5))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(
                                isDropTargeted ? theme.accent : theme.subtleBorder,
                                style: StrokeStyle(lineWidth: isDropTargeted ? 1.5 : 1, dash: [4, 3])
                            )
                            .background(
                                (isDropTargeted ? theme.accentSoft : theme.canvas.opacity(0.5))
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            )
                    )
                } else {
                    LazyVGrid(columns: columns, spacing: 10) {
                        ForEach(prefs.customThemes) { item in
                            ThemeMiniWireframeCard(
                                definition: item,
                                isDark: isDark,
                                isSelected: prefs.selectedThemeId == item.id,
                                onSelect: {
                                    prefs.useThemeDefaultAccent = true
                                    prefs.selectTheme(item)
                                },
                                onRename: {
                                    renamingTheme = item
                                    renameDraft = item.name
                                },
                                onExport: {
                                    exportTheme(item)
                                },
                                onDelete: {
                                    prefs.removeCustomTheme(id: item.id)
                                }
                            )
                        }
                    }
                }
            }
            .padding(14)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(isDropTargeted ? theme.accent : theme.subtleBorder, lineWidth: isDropTargeted ? 1.4 : 0.75)
            )
            .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
                handleFileDrop(providers)
            }
        }
        .sheet(isPresented: $showPasteSheet) {
            ThemePasteImportSheet { imported, format in
                let installed = prefs.installCustomThemes(imported)
                if let first = installed.first {
                    prefs.useThemeDefaultAccent = true
                    prefs.selectTheme(first)
                    importSuccessMessage = "Imported \(installed.count) \(format.badge) theme\(installed.count == 1 ? "" : "s") and applied \"\(first.name)\"."
                    importError = nil
                }
            }
        }
        .sheet(isPresented: $showScanSheet) {
            LocalIdeThemeScannerSheet(prefs: prefs) { importedCount, appliedName in
                importSuccessMessage = "Imported \(importedCount) theme\(importedCount == 1 ? "" : "s") and applied \"\(appliedName)\"."
                importError = nil
            }
        }
        .sheet(isPresented: $showOpenVsxSheet) {
            OpenVsxThemeBrowserSheet(prefs: prefs) { importedCount, appliedName in
                importSuccessMessage = "Installed \(importedCount) VS Code theme\(importedCount == 1 ? "" : "s") and applied \"\(appliedName)\"."
                importError = nil
            }
        }
        .alert("Rename Theme", isPresented: Binding(
            get: { renamingTheme != nil },
            set: { if !$0 { renamingTheme = nil } }
        )) {
            TextField("Theme name", text: $renameDraft)
            Button("Cancel", role: .cancel) { renamingTheme = nil }
            Button("Save") {
                if let target = renamingTheme {
                    prefs.renameCustomTheme(id: target.id, to: renameDraft)
                }
                renamingTheme = nil
            }
        }
    }

    private func openFileImportPanel() {
        let panel = NSOpenPanel()
        panel.title = "Import Theme Package or File"
        panel.message = "Select a VS Code .vsix package, VS Code (.json/.jsonc), Zed (.json), zxcz v1 (.json), or Ghostty theme file."
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        guard panel.runModal() == .OK else { return }
        importFiles(panel.urls)
    }

    private func handleFileDrop(_ providers: [NSItemProvider]) -> Bool {
        var matched = false
        for provider in providers where provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            matched = true
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                let url: URL?
                if let data = item as? Data {
                    url = URL(dataRepresentation: data, relativeTo: nil)
                } else {
                    url = item as? URL
                }
                guard let url else { return }
                Task { @MainActor in
                    importFiles([url])
                }
            }
        }
        return matched
    }

    private func importFiles(_ urls: [URL]) {
        var allImported: [AppThemeDefinition] = []
        var lastFormat: ThemeImportFormat = .vscode
        var firstError: String?

        for url in urls {
            do {
                if url.pathExtension.lowercased() == "vsix" {
                    let result = try ExternalThemeImporter.parseVsixArchive(at: url)
                    allImported.append(contentsOf: result.themes)
                    lastFormat = result.detectedFormat
                    continue
                }
                let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
                if let size = attrs[.size] as? NSNumber, size.intValue > ExternalThemeImporter.maxFileBytes {
                    throw ThemeImportError.fileTooLarge(size.intValue)
                }
                let text = try String(contentsOf: url, encoding: .utf8)
                let fallback = url.deletingPathExtension().lastPathComponent
                let result = try ExternalThemeImporter.parse(source: text, fallbackName: fallback)
                allImported.append(contentsOf: result.themes)
                lastFormat = result.detectedFormat
            } catch {
                if firstError == nil { firstError = "\(url.lastPathComponent): \(error.localizedDescription)" }
            }
        }

        if !allImported.isEmpty {
            let installed = prefs.installCustomThemes(allImported)
            let preferredAppearance = isDark ? "dark" : "light"
            let chosen = installed.first(where: { $0.primaryAppearance == preferredAppearance }) ?? installed.first
            if let chosen {
                prefs.useThemeDefaultAccent = true
                prefs.selectTheme(chosen)
                importSuccessMessage = "Imported \(installed.count) \(lastFormat.badge) theme\(installed.count == 1 ? "" : "s") and applied \"\(chosen.name)\"."
            }
            importError = firstError
        } else if let firstError {
            importError = firstError
            importSuccessMessage = nil
        }
    }

    private func exportCurrentTheme() {
        exportTheme(prefs.activeTheme)
    }

    private func exportTheme(_ target: AppThemeDefinition) {
        let json = ExternalThemeImporter.exportZxczV1JSON(target)
        let panel = NSSavePanel()
        panel.title = "Export Theme (zxcz v1 JSON)"
        panel.nameFieldStringValue = "\(target.id).zxcz-theme.json"
        panel.allowedContentTypes = [.json]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try json.write(to: url, atomically: true, encoding: .utf8)
            importSuccessMessage = "Exported \"\(target.name)\" to \(url.lastPathComponent)."
            importError = nil
        } catch {
            importError = "Failed to export theme: \(error.localizedDescription)"
        }
    }
}

// MARK: - Mini Wireframe Theme Preview Card

struct ThemeMiniWireframeCard: View {
    let definition: AppThemeDefinition
    let isDark: Bool
    let isSelected: Bool
    let onSelect: () -> Void
    var onRename: (() -> Void)? = nil
    var onExport: (() -> Void)? = nil
    var onDelete: (() -> Void)? = nil

    @State private var isHovered = false

    private var previewPalette: ThemeVariantPalette {
        if definition.primaryAppearance == "dark" { return definition.dark }
        if definition.primaryAppearance == "light" { return definition.light }
        return definition.palette(isDark: isDark)
    }

    var body: some View {
        let p = previewPalette
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 7) {
                // Mini app wireframe
                HStack(spacing: 0) {
                    // Mini sidebar
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 2.5) {
                            Circle().fill(p.statusDanger.swiftUIColor.opacity(0.75)).frame(width: 4, height: 4)
                            Circle().fill(p.statusWarning.swiftUIColor.opacity(0.75)).frame(width: 4, height: 4)
                            Circle().fill(p.doneGreen.swiftUIColor.opacity(0.75)).frame(width: 4, height: 4)
                        }
                        RoundedRectangle(cornerRadius: 2).fill(p.accent.swiftUIColor.opacity(0.32)).frame(height: 5)
                        RoundedRectangle(cornerRadius: 2).fill(p.textSecondary.swiftUIColor.opacity(0.30)).frame(width: 20, height: 3.5)
                        RoundedRectangle(cornerRadius: 2).fill(p.textTertiary.swiftUIColor.opacity(0.28)).frame(width: 24, height: 3.5)
                        Spacer(minLength: 0)
                    }
                    .padding(6)
                    .frame(width: 38)
                    .background(p.bgShell.swiftUIColor)

                    // Mini inset canvas
                    VStack(alignment: .leading, spacing: 4.5) {
                        // Heading bar
                        RoundedRectangle(cornerRadius: 2)
                            .fill(p.textEmphasis.swiftUIColor)
                            .frame(width: 58, height: 4.5)
                        // Prose + link line
                        HStack(spacing: 3) {
                            RoundedRectangle(cornerRadius: 1.5)
                                .fill(p.textBody.swiftUIColor.opacity(0.85))
                                .frame(width: 44, height: 3.5)
                            RoundedRectangle(cornerRadius: 1.5)
                                .fill(p.link.swiftUIColor)
                                .frame(width: 26, height: 3.5)
                        }
                        // Prose + inline code chip
                        HStack(spacing: 3) {
                            RoundedRectangle(cornerRadius: 1.5)
                                .fill(p.textBody.swiftUIColor.opacity(0.72))
                                .frame(width: 32, height: 3.5)
                            RoundedRectangle(cornerRadius: 2)
                                .fill(p.surface.swiftUIColor)
                                .frame(width: 24, height: 5)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 1)
                                        .fill(p.codeInlineFg.swiftUIColor.opacity(0.85))
                                        .frame(width: 16, height: 2)
                                )
                        }
                        // Mini code block with 3 syntax token bars
                        HStack(spacing: 3.5) {
                            RoundedRectangle(cornerRadius: 1.5).fill(p.syntax.keyword.swiftUIColor).frame(width: 14, height: 3)
                            RoundedRectangle(cornerRadius: 1.5).fill(p.syntax.function.swiftUIColor).frame(width: 20, height: 3)
                            RoundedRectangle(cornerRadius: 1.5).fill(p.syntax.string.swiftUIColor).frame(width: 16, height: 3)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 5)
                        .padding(.vertical, 4)
                        .background(p.bgCodeBlock.swiftUIColor, in: RoundedRectangle(cornerRadius: 4))
                    }
                    .padding(7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(p.canvas.swiftUIColor)
                }
                .frame(height: 62)
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(Color.primary.opacity(p.isDark ? 0.14 : 0.10), lineWidth: 0.7)
                )

                // Footer title & swatch
                HStack(spacing: 5) {
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 4) {
                            Text(definition.name)
                                .font(.system(size: 11.5, weight: .semibold))
                                .lineLimit(1)
                            if definition.sourceFormat != .builtIn {
                                Text(definition.sourceFormat.badge)
                                    .font(.system(size: 8.5, weight: .medium))
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(p.accent.swiftUIColor.opacity(0.16), in: Capsule())
                                    .foregroundStyle(p.accent.swiftUIColor)
                            }
                        }
                        Text(definition.subtitle)
                            .font(.system(size: 9.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 2)
                    if isSelected {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(p.accent.swiftUIColor)
                    } else {
                        Circle()
                            .fill(p.accent.swiftUIColor)
                            .frame(width: 9, height: 9)
                    }
                }
            }
            .padding(8)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(isSelected ? p.accent.swiftUIColor.opacity(0.10) : (isHovered ? Color.primary.opacity(0.04) : Color.clear))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(
                        isSelected ? p.accent.swiftUIColor : (isHovered ? Color.primary.opacity(0.16) : Color.primary.opacity(0.08)),
                        lineWidth: isSelected ? 1.4 : 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .contextMenu {
            if let onExport {
                Button("Export zxcz v1 JSON…", action: onExport)
            }
            if let onRename {
                Button("Rename…", action: onRename)
            }
            if let onDelete {
                Divider()
                Button("Delete Theme", role: .destructive, action: onDelete)
            }
        }
    }
}

// MARK: - Paste JSON / Text Theme Import Sheet

private struct ThemePasteImportSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    let onImport: ([AppThemeDefinition], ThemeImportFormat) -> Void

    @State private var rawText = ""
    @State private var customName = ""

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var parseState: Result<ThemeImportResult, Error>? {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return Result {
            try ExternalThemeImporter.parse(
                source: trimmed,
                fallbackName: customName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : customName
            )
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Paste External Theme")
                        .font(.system(size: 15, weight: .semibold))
                    Text("Supports VS Code (.json/.jsonc), Zed (.json), zxcz v1 (.json), and Ghostty themes.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 8) {
                Text("Name (optional)")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                TextField("Auto-detected from theme file", text: $customName)
                    .textFieldStyle(.roundedBorder)
            }

            TextEditor(text: $rawText)
                .font(.system(size: 11.5, design: .monospaced))
                .frame(minHeight: 200)
                .padding(6)
                .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.subtleBorder, lineWidth: 0.75))

            if let state = parseState {
                switch state {
                case .success(let result):
                    if let first = result.themes.first {
                        let preview = first.primaryAppearance == "light" ? first.light : first.dark
                        HStack(spacing: 12) {
                            ThemeMiniWireframeCard(
                                definition: first,
                                isDark: preview.isDark,
                                isSelected: true,
                                onSelect: {}
                            )
                            .frame(width: 195)
                            .allowsHitTesting(false)

                            VStack(alignment: .leading, spacing: 5) {
                                Label("Detected \(result.detectedFormat.badge) (\(result.themes.count) theme\(result.themes.count == 1 ? "" : "s"))", systemImage: "checkmark.circle.fill")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(theme.doneGreen)
                                Text(String(format: "Prose %.1f:1 · Headings %.1f:1 · Links %.1f:1",
                                            preview.proseContrastRatio,
                                            preview.headingContrastRatio,
                                            preview.linkContrastRatio))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(theme.textSecondary)
                                Text("Contrast is automatically calibrated for comfortable long-form reading.")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(theme.textTertiary)
                            }
                            Spacer()
                        }
                    }
                case .failure(let error):
                    Label(error.localizedDescription, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.statusDangerText)
                }
            }

            HStack {
                Button("Paste from Clipboard") {
                    if let clip = NSPasteboard.general.string(forType: .string) {
                        rawText = clip
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()

                if case .success(let result) = parseState {
                    Button("Import & Apply") {
                        var finalThemes = result.themes
                        let overrideName = customName.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !overrideName.isEmpty && finalThemes.count == 1 {
                            finalThemes[0].name = String(overrideName.prefix(48))
                        }
                        onImport(finalThemes, result.detectedFormat)
                        dismiss()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(theme.accent)
                    .keyboardShortcut(.defaultAction)
                } else {
                    Button("Import & Apply") {}
                        .buttonStyle(.borderedProminent)
                        .disabled(true)
                }
            }
        }
        .padding(18)
        .frame(width: 560, height: 480)
        .background(theme.canvas)
    }
}

// MARK: - Local IDE / Terminal Theme Scanner Sheet

private struct LocalIdeThemeScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var prefs: MacPreferences
    let onImported: (Int, String) -> Void

    @State private var isScanning = true
    @State private var discovered: [DiscoveredLocalTheme] = []
    @State private var searchQuery = ""
    @State private var selectedSource = "All"

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var sources: [String] {
        let unique = Array(Set(discovered.map(\.sourceApp))).sorted()
        return ["All"] + unique
    }

    private var filtered: [DiscoveredLocalTheme] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return discovered.filter { item in
            let sourceMatch = selectedSource == "All" || item.sourceApp == selectedSource
            let textMatch = q.isEmpty
                || item.theme.name.lowercased().contains(q)
                || item.sourceApp.lowercased().contains(q)
            return sourceMatch && textMatch
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Installed IDE & Terminal Themes")
                        .font(.system(size: 15, weight: .semibold))
                    Text("Read-only scan of ~/.vscode, ~/.cursor, ~/.config/zed/themes, and ~/.config/ghostty/themes.")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 8) {
                TextField("Filter discovered themes…", text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
                if sources.count > 2 {
                    Picker("Source", selection: $selectedSource) {
                        ForEach(sources, id: \.self) { src in
                            Text(src).tag(src)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: 260)
                }
            }

            if isScanning {
                VStack(spacing: 8) {
                    ProgressView()
                    Text("Scanning local IDE and terminal theme folders…")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filtered.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "paintpalette")
                        .font(.system(size: 24))
                        .foregroundStyle(theme.textTertiary)
                    Text(discovered.isEmpty ? "No external IDE or terminal themes found in default directories." : "No themes match \"\(searchQuery)\".")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVGrid(columns: [
                        GridItem(.flexible(), spacing: 10),
                        GridItem(.flexible(), spacing: 10),
                        GridItem(.flexible(), spacing: 10),
                    ], spacing: 10) {
                        ForEach(filtered) { item in
                            VStack(alignment: .leading, spacing: 4) {
                                ThemeMiniWireframeCard(
                                    definition: item.theme,
                                    isDark: item.theme.primaryAppearance != "light",
                                    isSelected: false,
                                    onSelect: {
                                        let installed = prefs.installCustomThemes([item.theme])
                                        if let first = installed.first {
                                            prefs.useThemeDefaultAccent = true
                                            prefs.selectTheme(first)
                                            onImported(installed.count, first.name)
                                            dismiss()
                                        }
                                    }
                                )
                                Text("From \(item.sourceApp)")
                                    .font(.system(size: 9.5))
                                    .foregroundStyle(theme.textTertiary)
                                    .padding(.leading, 4)
                            }
                        }
                    }
                    .padding(2)
                }
            }
        }
        .padding(18)
        .frame(width: 640, height: 500)
        .background(theme.canvas)
        .task {
            let items = await Task.detached(priority: .userInitiated) {
                LocalIdeThemeScanner.scan()
            }.value
            discovered = items
            isScanning = false
        }
    }
}

// MARK: - Open VSX Third-Party VS Code Theme Browser Sheet

private struct OpenVsxThemeBrowserSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var prefs: MacPreferences
    let onInstalled: (Int, String) -> Void

    private static let quickPresets: [(label: String, query: String)] = [
        ("Popular", ""),
        ("One Dark", "One Dark Pro"),
        ("Catppuccin", "Catppuccin"),
        ("Tokyo Night", "Tokyo Night"),
        ("Dracula", "Dracula"),
        ("GitHub", "GitHub Theme"),
        ("Ayu", "Ayu"),
        ("Monokai", "Monokai"),
        ("Kanagawa", "Kanagawa"),
        ("Nord", "Nord"),
    ]

    @State private var query = ""
    @State private var listings: [OpenVsxThemeListing] = []
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var installingId: String?
    @State private var statusBanner: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isDark: Bool { colorScheme == .dark }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("VS Code Theme Marketplace (Open VSX)")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    Text("Search and install community VS Code theme packages (.vsix) with automatic contrast calibration.")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.textSecondary)
                }
                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.textTertiary)
                    TextField("Search Open VSX themes (e.g. One Dark Pro, Catppuccin, Dracula)…", text: $query)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .onSubmit {
                            Task { await performSearch() }
                        }
                    if !query.isEmpty {
                        Button {
                            query = ""
                            Task { await performSearch() }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(theme.textTertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(theme.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.subtleBorder, lineWidth: 0.75))

                Button("Search") {
                    Task { await performSearch() }
                }
                .buttonStyle(.borderedProminent)
                .tint(theme.accent)
                .controlSize(.small)
                .disabled(isLoading)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Self.quickPresets, id: \.label) { preset in
                        let selected = query.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(preset.query) == .orderedSame
                        Button {
                            query = preset.query
                            Task { await performSearch() }
                        } label: {
                            Text(preset.label)
                                .font(.system(size: 11, weight: selected ? .semibold : .medium))
                                .foregroundStyle(selected ? theme.accentText : theme.textSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(selected ? theme.accentSoft : theme.surface, in: Capsule())
                                .overlay(
                                    Capsule().strokeBorder(selected ? theme.accent.opacity(0.6) : theme.hairlineBorder, lineWidth: 0.75)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if let errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusDanger)
                    Text(errorMessage)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusDangerText)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(theme.statusDanger.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            }

            if let statusBanner {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.doneGreen)
                    Text(statusBanner)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusRunningText)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(theme.doneGreen.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            }

            if isLoading && listings.isEmpty {
                VStack(spacing: 8) {
                    ProgressView()
                    Text("Loading themes from Open VSX…")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if listings.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "paintpalette")
                        .font(.system(size: 24))
                        .foregroundStyle(theme.textTertiary)
                    Text("No VS Code themes matched your search.")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(listings) { item in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(item.displayName)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(theme.textPrimary)
                                            .lineLimit(1)
                                        Text(item.namespace)
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(theme.textTertiary)
                                            .lineLimit(1)
                                        if !item.version.isEmpty {
                                            Text("v\(item.version)")
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(theme.textTertiary)
                                        }
                                        if item.downloadCount > 0 {
                                            Text("↓ \(item.formattedDownloads)")
                                                .font(.system(size: 10, design: .monospaced))
                                                .foregroundStyle(theme.textSecondary)
                                        }
                                    }
                                    if !item.description.isEmpty {
                                        Text(item.description)
                                            .font(.system(size: 11))
                                            .foregroundStyle(theme.textSecondary)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer(minLength: 8)
                                if installingId == item.id {
                                    ProgressView()
                                        .controlSize(.small)
                                        .frame(width: 66)
                                } else {
                                    Button("Install") {
                                        Task { await install(item) }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(installingId != nil)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(theme.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                            )
                        }
                    }
                    .padding(1)
                }
            }
        }
        .padding(18)
        .frame(width: 660, height: 520)
        .background(theme.canvas)
        .task {
            if listings.isEmpty {
                await performSearch()
            }
        }
    }

    private func performSearch() async {
        isLoading = true
        errorMessage = nil
        do {
            let results = try await OpenVsxThemeRegistry.search(query: query)
            listings = results
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func install(_ listing: OpenVsxThemeListing) async {
        installingId = listing.id
        errorMessage = nil
        statusBanner = nil
        do {
            let extracted = try await OpenVsxThemeRegistry.downloadAndExtractThemes(from: listing)
            let installed = prefs.installCustomThemes(extracted)
            let preferredAppearance = isDark ? "dark" : "light"
            let chosen = installed.first(where: { $0.primaryAppearance == preferredAppearance }) ?? installed.first
            if let chosen {
                prefs.useThemeDefaultAccent = true
                prefs.selectTheme(chosen)
                statusBanner = "Installed \(installed.count) theme\(installed.count == 1 ? "" : "s") from \"\(listing.displayName)\" and applied \"\(chosen.name)\"."
                onInstalled(installed.count, chosen.name)
            }
        } catch {
            errorMessage = "\(listing.displayName): \(error.localizedDescription)"
        }
        installingId = nil
    }
}

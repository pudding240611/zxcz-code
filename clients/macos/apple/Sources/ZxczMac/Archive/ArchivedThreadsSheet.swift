import SwiftUI

extension FfiArchivedThread: Identifiable {}

struct ArchivedThreadsSheet: View {
    let browser: ThreadArchiveBrowser<FfiArchivedThread>
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var searchQuery: String = ""
    @State private var selectedProject: String? = nil
    @FocusState private var isSearchFocused: Bool

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var allRows: [FfiArchivedThread] {
        browser.rows ?? []
    }

    private var projectNames: [String] {
        ThreadArchiveFilter.availableProjects(in: allRows, projectTitle: \.projectTitle)
    }

    private var filteredRows: [FfiArchivedThread] {
        ThreadArchiveFilter.filter(
            allRows,
            query: searchQuery,
            projectFilter: selectedProject,
            title: \.title,
            projectTitle: \.projectTitle
        )
    }

    private var isFiltering: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedProject != nil
    }

    var body: some View {
        VStack(spacing: 0) {
            // 1. Unified modal header
            VStack(spacing: 10) {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                            .fill(theme.bgSubtle)
                            .frame(width: 28, height: 28)
                            .overlay(
                                RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                    .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                            )
                        Image(systemName: "archivebox")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }

                    VStack(alignment: .leading, spacing: 1.5) {
                        HStack(spacing: 6) {
                            Text("Archived Threads")
                                .font(AppTypography.windowTitle)
                                .foregroundStyle(theme.textPrimary)
                            if let rows = browser.rows, !rows.isEmpty {
                                Text("\(rows.count)")
                                    .font(AppTypography.micro.monospacedDigit())
                                    .foregroundStyle(theme.textSecondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(theme.bgSubtle, in: Capsule())
                            }
                        }
                        Text(browser.serverLabel)
                            .font(AppTypography.caption)
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 8)

                    Button {
                        Task { await browser.refresh() }
                    } label: {
                        if browser.work == .loading {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                    .disabled(browser.work != .idle)
                    .help("Refresh archived threads")

                    Button {
                        dismiss()
                    } label: {
                        Text("Esc")
                            .font(AppTypography.monoCaption)
                            .foregroundStyle(theme.textSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                    .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)
                    .help("Close (Esc)")
                }

                // 2. Search input
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isSearchFocused ? theme.accent : theme.textTertiary)
                    TextField("Search archived threads or projects…", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(AppTypography.body)
                        .foregroundStyle(theme.textPrimary)
                        .focused($isSearchFocused)
                        .onKeyPress(.escape) {
                            if !searchQuery.isEmpty || selectedProject != nil {
                                searchQuery = ""
                                selectedProject = nil
                                return .handled
                            }
                            dismiss()
                            return .handled
                        }
                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                            isSearchFocused = true
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(theme.textTertiary)
                        }
                        .buttonStyle(.plain)
                        .help("Clear search")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7.5)
                .background(theme.canvas, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                        .strokeBorder(isSearchFocused ? theme.accentBorder : theme.subtleBorder, lineWidth: 0.8)
                )

                // 3. Project filter pills (shown when archived threads span multiple projects)
                if projectNames.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            projectFilterPill(title: "All", isSelected: selectedProject == nil) {
                                selectedProject = nil
                            }
                            ForEach(projectNames, id: \.self) { project in
                                projectFilterPill(title: project, isSelected: selectedProject == project) {
                                    selectedProject = selectedProject == project ? nil : project
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if let error = browser.error {
                HStack(spacing: AppSpacing.sm) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.statusWarning)
                    Text(error)
                        .font(AppTypography.caption)
                        .foregroundStyle(theme.statusWarningText)
                        .lineLimit(2)
                    Spacer()
                    Button("Retry") {
                        Task { await browser.refresh() }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(browser.work != .idle)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(theme.statusWarning.opacity(0.10))
                .overlay(alignment: .bottom) {
                    Rectangle().fill(theme.statusWarning.opacity(0.22)).frame(height: 0.75)
                }
            }

            // 4. Archived threads body
            Group {
                if browser.work == .loading && allRows.isEmpty {
                    VStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading archived threads…")
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if allRows.isEmpty {
                    if browser.error != nil {
                        VStack(spacing: 10) {
                            Image(systemName: "wifi.exclamationmark")
                                .font(.system(size: 22))
                                .foregroundStyle(theme.textTertiary)
                            Text("Unable to Load Archived Threads")
                                .font(AppTypography.sectionTitle)
                                .foregroundStyle(theme.textPrimary)
                            Button("Try Again") {
                                Task { await browser.refresh() }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        VStack(spacing: 8) {
                            Image(systemName: "archivebox")
                                .font(.system(size: 22))
                                .foregroundStyle(theme.textTertiary)
                            Text("No Archived Threads")
                                .font(AppTypography.sectionTitle)
                                .foregroundStyle(theme.textPrimary)
                            Text("Threads you archive appear here and can be restored anytime.")
                                .font(AppTypography.callout)
                                .foregroundStyle(theme.textSecondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else if filteredRows.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 20))
                            .foregroundStyle(theme.textTertiary)
                        Text("No Matching Threads")
                            .font(AppTypography.sectionTitle)
                            .foregroundStyle(theme.textPrimary)
                        Text("No archived threads matched your current filter.")
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textSecondary)
                        Button("Clear Filter") {
                            searchQuery = ""
                            selectedProject = nil
                            isSearchFocused = true
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .padding(.top, 2)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 4) {
                            ForEach(filteredRows) { row in
                                ArchivedThreadRowView(
                                    row: row,
                                    isRestoring: browser.work == .restoring(row.id),
                                    isBusy: browser.work != .idle,
                                    theme: theme
                                ) {
                                    Task { await browser.restore(row.id) }
                                }
                            }
                        }
                        .padding(10)
                    }
                    .borderlessOverlayScrollbars()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.canvas)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            // 5. Unified footer
            HStack(spacing: 10) {
                Image(systemName: "info.circle")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.textTertiary)
                Text("Restoring a thread also restores any side chats archived with it.")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textTertiary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if !allRows.isEmpty {
                    Text(isFiltering ? "\(filteredRows.count) of \(allRows.count)" : "\(allRows.count) archived")
                        .font(AppTypography.micro.monospacedDigit())
                        .foregroundStyle(theme.textSecondary)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(theme.surface)
        }
        .frame(width: 580, height: 460)
        .background(theme.canvas)
        .tint(theme.accent)
        .onChange(of: projectNames) { _, names in
            if let selectedProject, !names.contains(selectedProject) {
                self.selectedProject = nil
            }
        }
        .task {
            isSearchFocused = true
            await browser.refresh()
        }
    }

    private func projectFilterPill(title: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(isSelected ? theme.textPrimary : theme.textSecondary)
                .lineLimit(1)
                .padding(.horizontal, 8.5)
                .padding(.vertical, 3.5)
                .background(isSelected ? theme.selected : theme.canvas.opacity(0.75), in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(isSelected ? theme.selectedBorder : theme.hairlineBorder, lineWidth: 0.75)
                )
        }
        .buttonStyle(.plain)
        .fixedSize()
    }
}

private struct ArchivedThreadRowView: View {
    let row: FfiArchivedThread
    let isRestoring: Bool
    let isBusy: Bool
    let theme: AppTheme
    let onRestore: () -> Void

    @State private var isRestoreHovered = false

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(row.title)
                    .font(AppTypography.bodyMedium)
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let project = row.projectTitle, !project.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "folder")
                            .font(.system(size: 9.5))
                            .foregroundStyle(theme.folderBlue.opacity(0.8))
                        Text(project)
                            .font(AppTypography.caption)
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: 10)

            Button(action: onRestore) {
                HStack(spacing: 4) {
                    if isRestoring {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.uturn.backward")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    Text(isRestoring ? "Restoring…" : "Restore")
                        .font(AppTypography.captionMedium)
                }
                .foregroundStyle(isRestoreHovered && !isBusy ? theme.accentText : theme.textPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    (isRestoreHovered && !isBusy) ? theme.accentSoft : theme.surface,
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(
                            (isRestoreHovered && !isBusy) ? theme.accentBorder : theme.subtleBorder,
                            lineWidth: 0.75
                        )
                )
            }
            .buttonStyle(.plain)
            .disabled(isBusy)
            .onHover { isRestoreHovered = $0 }
            .accessibilityLabel("Restore " + row.title)
            .accessibilityHint("Also restores side chats archived with this thread.")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .interactiveRowBackground(isSelected: false, cornerRadius: AppRadius.md)
    }
}

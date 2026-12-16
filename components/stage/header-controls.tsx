'use client';

import { useState, type ReactNode } from 'react';
import {
  MoreHorizontal,
  MoreVertical,
  Languages,
  Archive,
  Download,
  FileCode,
  FileDown,
  Film,
  Loader2,
  Minimize2,
  Monitor,
  Moon,
  NotebookText,
  Package,
  Settings,
  Sparkles,
  Sun,
} from 'lucide-react';
import Link from 'next/link';
import { supportedLocales } from '@/lib/i18n';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useTheme } from '@/lib/hooks/use-theme';
import { useStageStore } from '@/lib/store';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import { useExportPPTX } from '@/lib/export/use-export-pptx';
import { useExportClassroom } from '@/lib/export/use-export-classroom';
import { classroomHasPlaybackMedia, useExportHtml } from '@/lib/export/use-export-html';
import { isScriptExportReady, useExportScript } from '@/lib/export/use-export-script';
import { isVideoExportEnabled } from '@/lib/config/feature-flags';
import { showViewerCopyHint } from '@/lib/export/copy-hint';
import { isWorkbenchEnabled } from '@/lib/config/feature-flags';
import { useVideoRenderStore } from '@/lib/store/video-render';
import { CircularProgress } from '@/components/ui/circular-progress';
import { VideoExportDialog } from './video-export-dialog';
import { LanguageSwitcher } from '../language-switcher';
import { SettingsDialog } from '../settings';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import type { StageMode } from '@/lib/types/stage';
import { ClassroomModeSwitch } from '@/components/workbench/ClassroomModeSwitch';

interface ExportMenuItemProps {
  readonly icon: ReactNode;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly className?: string;
}

function ExportMenuItem({
  icon,
  label,
  description,
  onSelect,
  disabled,
  title,
  className,
}: ExportMenuItemProps) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={onSelect}
      className={cn('cursor-pointer gap-2.5', className)}
      title={title}
    >
      {icon}
      {description ? (
        <div>
          <div>{label}</div>
          <div className="text-[11px] text-fg-tertiary">{description}</div>
        </div>
      ) : (
        <span>{label}</span>
      )}
    </DropdownMenuItem>
  );
}

const PILL_ICON_BUTTON =
  'size-[26px] flex items-center justify-center rounded-full text-icon hover:bg-card dark:hover:bg-subtle hover:text-fg hover:shadow-sm transition-all group';

/**
 * The 32×18 Pro switch: a 1px transparent border plus 1px padding around the
 * 16px thumb, so the thumb travels 12px (shadcn's default thumb travel is
 * 16px for its 36px track). The unchecked track is the line-strong stroke.
 */
const PRO_SWITCH_CLASS =
  'h-[18px] w-8 border px-px shadow-none data-[state=unchecked]:bg-line-strong [&[data-state=checked]>span]:translate-x-3 [&>span]:shadow-sm';

/** 44px rows in the ⋯ menu: touch targets on tablet */
const OVERFLOW_ROW_CLASS = 'min-h-11 cursor-pointer gap-2.5';
const SELECTED_ROW_CLASS = 'bg-accent-soft text-accent-text';
interface HeaderControlsProps {
  readonly mode?: StageMode;
  readonly proModeActive?: boolean;
  readonly overflowIcon?: 'horizontal' | 'vertical';
  readonly canEdit?: boolean;
  readonly onToggleEditMode?: () => void;
  /**
   * The workbench is part of this build. The edit control becomes the
   * workspace's Learn | Edit switch (still flipping THIS page's editor), and
   * `onOpenInWorkspace`, when the workspace is reachable, adds the collapse
   * glyph that opens this course in it — the standalone page is the
   * workspace's full-screen classroom, entered from outside.
   */
  readonly workbenchControls?: boolean;
  readonly onOpenInWorkspace?: () => void;
  /**
   * Someone viewing a course they do not own: where to make a course of their
   * own (the workbench). Shown before the export control, in the accent; an
   * icon alone on a narrow screen, so the course title keeps its room.
   */
  readonly makeOwnCourseHref?: string;
  readonly showGlobalControls?: boolean;
  readonly showCourseActions?: boolean;
  /**
   * `default` — the chunky h-9 pill used in the playback Stage Header.
   * `compact` — slightly tighter padding for embedding in CommandBar's
   * right slot (Pro mode chrome already eats height, so the pill backs
   * off ring weight / blur to keep the CommandBar quiet).
   */
  readonly variant?: 'default' | 'compact' | 'overflow';
}

/**
 * Stage-level global controls: language picker, theme picker, settings
 * modal trigger, and the Pro Switch. Extracted out of `Header` so the
 * Pro mode CommandBar can absorb the same affordances and the playback
 * Header doesn't need to stay mounted just to host them — Pro mode
 * therefore lands on a single top-chrome bar instead of stacking the
 * Stage Header above the EditShell CommandBar.
 *
 * Only one instance is ever mounted at a time (Stage renders Header
 * for playback and EditShell.CommandBar's trailing slot for edit, but
 * never both), so dropdown / dialog state and refs stay co-located
 * here without cross-instance leakage.
 */
export function HeaderControls({
  mode,
  canEdit,
  onToggleEditMode,
  workbenchControls = false,
  onOpenInWorkspace,
  makeOwnCourseHref,
  showGlobalControls = true,
  showCourseActions = true,
  variant = 'default',
  proModeActive,
  overflowIcon = 'horizontal',
}: HeaderControlsProps) {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [videoDialogOpen, setVideoDialogOpen] = useState(false);

  // Export plumbing — uses the stage / media task stores to check
  // readiness, then hands off to the export hooks. Available in both
  // playback and edit chrome so the icon's screen position is stable
  // across mode swaps (was previously in `Header` only, missing from
  // CommandBar's right cluster).
  const scenes = useStageStore((s) => s.scenes);
  const generatingOutlines = useStageStore((s) => s.generatingOutlines);
  const failedOutlines = useStageStore((s) => s.failedOutlines);
  const isOwner = useStageStore((s) => s.isOwner);
  const mediaTasks = useMediaGenerationStore((s) => s.tasks);
  const { exporting: isExporting, exportPPTX, exportResourcePack } = useExportPPTX();
  const { exporting: isExportingZip, exportClassroomZip } = useExportClassroom();
  const { exporting: isExportingHtml, exportStandaloneHtml } = useExportHtml();
  const { exporting: isExportingScript, exportScriptDocx, exportScriptMd } = useExportScript();
  const videoExportEnabled = isVideoExportEnabled();
  // Video render lives in a global store so its progress ring stays on the
  // export button even after the menu closes / scenes switch mid-render.
  const videoRendering = useVideoRenderStore(
    (s) =>
      s.status === 'compiling' ||
      s.status === 'uploading' ||
      s.status === 'queued' ||
      s.status === 'rendering',
  );
  const videoRenderPercent = useVideoRenderStore((s) => s.percent);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  // Keep the original full-generation gate for the export menu. Script files
  // are text-only, but the latest review confirmed that this menu intentionally
  // stays unavailable until all media tasks have completed or failed.
  const canExport = isScriptExportReady({ scenes, generatingOutlines, failedOutlines }, mediaTasks);
  const anyExporting = isExporting || isExportingZip || isExportingHtml || isExportingScript;
  const exportLabel = canExport ? t('export.pptx') : t('share.notReady');
  // Only read while the menu is open: the scan walks every scene's actions.
  const htmlHasPlaybackMedia = exportMenuOpen && classroomHasPlaybackMedia(scenes);

  const compact = variant === 'compact';
  const editChecked = proModeActive ?? mode === 'edit';
  const editDisabled = !canEdit && mode !== 'edit';
  // The workbench's form of the edit control: Learn | Edit, then the way into
  // the workspace. Both act on this page; the switch flips its own editor.
  const workbenchCluster =
    workbenchControls && (onToggleEditMode || onOpenInWorkspace) ? (
      <div className="flex shrink-0 items-center gap-2" data-testid="classroom-workbench-controls">
        {onToggleEditMode ? (
          <ClassroomModeSwitch
            learning={!editChecked}
            editingAllowed={!editDisabled}
            editingHint={editDisabled ? t('stage.editDisabledHint') : undefined}
            onLearn={() => {
              if (editChecked) onToggleEditMode();
            }}
            onEdit={() => {
              if (!editChecked && !editDisabled) onToggleEditMode();
            }}
          />
        ) : null}
        {onOpenInWorkspace ? (
          <button
            type="button"
            data-testid="classroom-open-in-workspace"
            onClick={onOpenInWorkspace}
            aria-label={t('stage.openInWorkspace')}
            title={t('stage.openInWorkspaceHint')}
            className={cn(
              'inline-flex shrink-0 items-center justify-center rounded-lg border shadow-sm transition-colors',
              'bg-white/80 dark:bg-card/70 border-line/70 dark:border-line/60',
              'text-accent-text dark:text-accent-text hover:border-accent-line dark:hover:border-accent-line/50',
              compact ? 'size-8' : 'size-9',
            )}
          >
            <Minimize2 className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    ) : null;

  // Export / Download. Not a settings function, so not inside the settings
  // pill: a sibling to the right of the edit switch — or, with the workbench
  // controls, to their left, so the collapse glyph stays at the far right
  // where the workspace's full-screen header keeps it.
  const exportMenuItems = (
    <>
      {/* PPTX and Resource Pack: choose per export whether quiz,
              interactive and PBL scenes get placeholder slides. */}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          disabled={!canExport}
          title={canExport ? undefined : t('export.mediaPending')}
          className="cursor-pointer gap-2.5"
        >
          <FileDown className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />
          <span>{t('export.pptx')}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-[240px]">
          <ExportMenuItem
            disabled={!canExport}
            onSelect={() => exportPPTX({ includePlaceholders: true })}
            icon={<FileDown className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
            label={t('export.withPlaceholders')}
            description={t('export.withPlaceholdersDesc')}
          />
          <ExportMenuItem
            disabled={!canExport}
            onSelect={() => exportPPTX({ includePlaceholders: false })}
            icon={<FileDown className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
            label={t('export.slidesOnly')}
            description={t('export.slidesOnlyDesc')}
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          disabled={!canExport}
          title={canExport ? undefined : t('export.mediaPending')}
          className="cursor-pointer gap-2.5"
        >
          <Package className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />
          <div>
            <div>{t('export.resourcePack')}</div>
            <div className="text-[11px] text-fg-tertiary">{t('export.resourcePackDesc')}</div>
          </div>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-[240px]">
          <ExportMenuItem
            disabled={!canExport}
            onSelect={() => exportResourcePack({ includePlaceholders: true })}
            icon={<Package className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
            label={t('export.packWithPlaceholders')}
            description={t('export.withPlaceholdersDesc')}
          />
          <ExportMenuItem
            disabled={!canExport}
            onSelect={() => exportResourcePack({ includePlaceholders: false })}
            icon={<Package className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
            label={t('export.packSlidesOnly')}
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <ExportMenuItem
        disabled={!canExport || isExportingZip}
        onSelect={exportClassroomZip}
        title={canExport ? undefined : t('export.mediaPending')}
        icon={<Archive className="w-4 h-4 text-fg-tertiary shrink-0" />}
        label={t('export.classroomZip')}
        description={t('export.classroomZipDesc')}
      />
      {/* Standalone HTML: choose per export whether narration audio and
              video clips are embedded. The option that fits the classroom
              comes first: with narration and video when the classroom has narration
              audio or slide video. */}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          disabled={!canExport}
          title={canExport ? undefined : t('export.mediaPending')}
          className="cursor-pointer gap-2.5"
        >
          <FileCode className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />
          <div>
            <div>{t('export.html')}</div>
            <div className="text-[11px] text-fg-tertiary">{t('export.htmlDesc')}</div>
          </div>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-[240px]">
          {(htmlHasPlaybackMedia
            ? (['narration', 'silent'] as const)
            : (['silent', 'narration'] as const)
          ).map((variant) => (
            <ExportMenuItem
              key={variant}
              disabled={!canExport || isExportingHtml}
              onSelect={() => exportStandaloneHtml({ includeNarration: variant === 'narration' })}
              icon={<FileCode className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
              label={t(variant === 'narration' ? 'export.htmlWithNarration' : 'export.htmlSilent')}
              description={t(
                variant === 'narration' ? 'export.htmlWithNarrationDesc' : 'export.htmlSilentDesc',
              )}
            />
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          disabled={!canExport}
          title={canExport ? undefined : t('export.mediaPending')}
          className="cursor-pointer gap-2.5"
        >
          <NotebookText className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />
          <span>{t('export.script')}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-[240px]">
          <ExportMenuItem
            disabled={!canExport || isExportingScript}
            onSelect={exportScriptMd}
            icon={<NotebookText className="w-4 h-4 text-fg-tertiary shrink-0" aria-hidden="true" />}
            label={t('export.scriptMd')}
            description={t('export.scriptMdDesc')}
          />
          <ExportMenuItem
            disabled={!canExport || isExportingScript}
            onSelect={exportScriptDocx}
            icon={<NotebookText className="w-4 h-4 text-fg-tertiary" aria-hidden="true" />}
            label={t('export.scriptDocx')}
            description={t('export.scriptDocxDesc')}
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {videoExportEnabled && (
        <ExportMenuItem
          disabled={!canExport}
          onSelect={() => setVideoDialogOpen(true)}
          className="border-t border-line"
          title={canExport ? undefined : t('export.mediaPending')}
          icon={<Film className="w-4 h-4 text-fg-tertiary shrink-0" />}
          label={t('export.video')}
          description={t('export.videoDesc')}
        />
      )}
      {showViewerCopyHint({ isOwner, workbench: !isOwner && isWorkbenchEnabled(), scenes }) ? (
        // Someone else's course: how to make an editable copy of their own.
        <p
          data-testid="export-viewer-copy-hint"
          className="mx-2 mt-1 mb-1 max-w-[260px] border-t border-line pt-2 text-[11px] leading-snug text-fg-tertiary dark:border-line dark:text-fg-tertiary"
        >
          {t('export.viewerCopyHint', {
            zip: t('export.classroomZip'),
            courses: t('workspace.nav.myCourses'),
            importLabel: t('import.classroom'),
          })}
        </p>
      ) : null}
    </>
  );
  const exportMenu = showCourseActions ? (
    <DropdownMenu modal={false} open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          disabled={!canExport || anyExporting}
          title={anyExporting ? t('export.exporting') : exportLabel}
          className={cn(
            'shrink-0 p-2 rounded-full transition-all',
            canExport && !anyExporting
              ? 'text-fg-tertiary hover:bg-white dark:hover:bg-subtle hover:text-fg dark:hover:text-fg hover:shadow-sm'
              : 'text-fg-secondary cursor-not-allowed opacity-50',
          )}
          aria-label={exportLabel}
        >
          {anyExporting ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : videoRendering ? (
            // Persistent ring: video render runs in the background; keep it
            // visible on the button whether or not the menu is open.
            <CircularProgress value={videoRenderPercent} size={20} className="text-primary" />
          ) : (
            <Download className="w-4 h-4" />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="min-w-[240px]">
        {exportMenuItems}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  if (variant === 'overflow' && (showGlobalControls || showCourseActions)) {
    const proDisabled = !canEdit && mode !== 'edit';
    const ThemeIcon = theme === 'dark' ? Moon : theme === 'system' ? Monitor : Sun;
    return (
      <div className="flex shrink-0 items-center">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="header-overflow-menu"
              aria-label={t('stage.headerMenu')}
              title={anyExporting ? t('export.exporting') : t('stage.headerMenu')}
              className="flex size-11 shrink-0 items-center justify-center rounded-[10px] text-icon transition-colors outline-none hover:bg-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-ring/50 cursor-pointer"
            >
              {anyExporting ? (
                <Loader2 className="size-5 animate-spin" />
              ) : videoRendering ? (
                // The background render's ring stays on the trigger
                <CircularProgress value={videoRenderPercent} size={20} className="text-primary" />
              ) : overflowIcon === 'vertical' ? (
                <MoreVertical className="size-5" />
              ) : (
                <MoreHorizontal className="size-5" />
              )}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4} className="min-w-[240px]">
            {showGlobalControls && (
              <>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className={OVERFLOW_ROW_CLASS}>
                    <Languages className="size-4 text-icon" aria-hidden="true" />
                    <span className="flex-1">{t('settings.language')}</span>
                    <span className="text-xs font-semibold text-fg-tertiary">
                      {supportedLocales.find((l) => l.code === locale)?.shortLabel ?? locale}
                    </span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-[160px]">
                    {supportedLocales.map((l) => (
                      <DropdownMenuItem
                        key={l.code}
                        onSelect={() => setLocale(l.code)}
                        className={cn(OVERFLOW_ROW_CLASS, locale === l.code && SELECTED_ROW_CLASS)}
                      >
                        {l.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className={OVERFLOW_ROW_CLASS}>
                    <ThemeIcon className="size-4 text-icon" aria-hidden="true" />
                    <span>{t('settings.theme')}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-[160px]">
                    {(
                      [
                        ['light', Sun],
                        ['dark', Moon],
                        ['system', Monitor],
                      ] as const
                    ).map(([value, Icon]) => (
                      <DropdownMenuItem
                        key={value}
                        onSelect={() => setTheme(value)}
                        className={cn(OVERFLOW_ROW_CLASS, theme === value && SELECTED_ROW_CLASS)}
                      >
                        <Icon className="size-4" />
                        {t(`settings.themeOptions.${value}`)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuItem
                  onSelect={() => setSettingsOpen(true)}
                  className={OVERFLOW_ROW_CLASS}
                >
                  <Settings className="size-4 text-icon" aria-hidden="true" />
                  {t('settings.title')}
                </DropdownMenuItem>
              </>
            )}

            {/* The Pro switch row: the page's one role="switch", as on desktop */}
            {onToggleEditMode && (
              <>
                {showGlobalControls && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  role="switch"
                  aria-checked={editChecked}
                  aria-label={editChecked ? t('stage.doneEditing') : t('stage.editCourse')}
                  disabled={proDisabled}
                  title={proDisabled ? t('stage.proModeDisabledHint') : undefined}
                  onSelect={onToggleEditMode}
                  className={OVERFLOW_ROW_CLASS}
                >
                  <span
                    className={cn(
                      'flex-1 font-semibold',
                      editChecked ? 'text-accent-text' : 'text-fg-secondary',
                    )}
                  >
                    {t('edit.proMode')}
                  </span>
                  <span
                    aria-hidden="true"
                    data-state={editChecked ? 'checked' : 'unchecked'}
                    className={cn(
                      'inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-transparent px-px transition-colors',
                      editChecked ? 'bg-primary' : 'bg-line-strong',
                    )}
                  >
                    <span
                      className={cn(
                        'block size-4 rounded-full bg-background shadow-sm transition-transform',
                        editChecked && 'translate-x-3',
                      )}
                    />
                  </span>
                </DropdownMenuItem>
              </>
            )}

            {showCourseActions && (
              <>
                {(showGlobalControls || onToggleEditMode) && <DropdownMenuSeparator />}
                <DropdownMenuSub onOpenChange={setExportMenuOpen}>
                  <DropdownMenuSubTrigger
                    disabled={!canExport || anyExporting}
                    title={canExport ? undefined : t('export.mediaPending')}
                    className={OVERFLOW_ROW_CLASS}
                  >
                    <Download className="size-4 text-icon" aria-hidden="true" />
                    <span>{t('stage.exportMenu')}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-[240px]">
                    {exportMenuItems}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
        {videoExportEnabled && (
          <VideoExportDialog open={videoDialogOpen} onOpenChange={setVideoDialogOpen} />
        )}
      </div>
    );
  }

  if (!showGlobalControls && !showCourseActions) {
    if (workbenchCluster) return workbenchCluster;
    return onToggleEditMode ? (
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-fg-secondary">{t('edit.proMode')}</span>
        <Switch
          checked={editChecked}
          onCheckedChange={onToggleEditMode}
          disabled={!canEdit}
          aria-label={editChecked ? t('stage.doneEditing') : t('stage.editCourse')}
        />
      </div>
    ) : null;
  }

  if (!workbenchControls && !makeOwnCourseHref && showGlobalControls && showCourseActions) {
    const proChecked = editChecked;
    return (
      <div className="flex items-center gap-2.5">
        <div className="shrink-0 flex items-center gap-0.5 h-8 px-1 rounded-full border border-line bg-white/70 dark:bg-card/60">
          {/* Language — Radix DropdownMenu so its menu portals to body
            and never gets clipped by an ancestor's overflow-hidden. */}
          <LanguageSwitcher size="sm" />

          {/* Theme — same Portal-backed DropdownMenu pattern. Non-modal keeps
            Radix from body scroll-locking a fixed-height classroom layout. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" className={PILL_ICON_BUTTON} aria-label={t('settings.theme')}>
                {theme === 'light' && <Sun className="w-4 h-4" />}
                {theme === 'dark' && <Moon className="w-4 h-4" />}
                {theme === 'system' && <Monitor className="w-4 h-4" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} className="min-w-[140px]">
              <DropdownMenuItem
                onSelect={() => setTheme('light')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'light' && 'bg-accent-soft text-accent-text',
                )}
              >
                <Sun className="w-4 h-4" />
                {t('settings.themeOptions.light')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('dark')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'dark' && 'bg-accent-soft text-accent-text',
                )}
              >
                <Moon className="w-4 h-4" />
                {t('settings.themeOptions.dark')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('system')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'system' && 'bg-accent-soft text-accent-text',
                )}
              >
                <Monitor className="w-4 h-4" />
                {t('settings.themeOptions.system')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Settings */}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className={PILL_ICON_BUTTON}
            aria-label={t('settings.title')}
          >
            <Settings className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" />
          </button>
        </div>

        {/* Pro Switch — toggle property: on/off both clickable, not a
          one-way "Done" button. Disabled only when the current scene
          can't be entered (pending/generating/etc.). Fades in with its
          host bar on the mode swap (no cross-bar layoutId morph: the
          playback Header and edit CommandBar have different left-side
          widths, so morphing made the pill visibly drift). */}
        {onToggleEditMode && (
          <label
            className={cn(
              'shrink-0 inline-flex items-center gap-2.5 h-8 pl-3 pr-2.5 rounded-full border transition-colors duration-200',
              'bg-white/70 dark:bg-card/60',
              proChecked ? 'border-accent-line' : 'border-line',
              !canEdit && mode !== 'edit'
                ? 'opacity-60 cursor-not-allowed'
                : 'cursor-pointer hover:border-accent-line',
            )}
            // When disabled (e.g. the course-complete placeholder), explain why
            // on hover and point the user to a real scene instead of a bare
            // "Edit course" label they can't act on.
            title={
              !canEdit && mode !== 'edit'
                ? t('stage.proModeDisabledHint')
                : proChecked
                  ? t('stage.doneEditing')
                  : t('stage.editCourse')
            }
          >
            <span
              className={cn(
                'text-xs font-semibold select-none transition-colors duration-200',
                proChecked ? 'text-accent-text' : 'text-fg-secondary',
              )}
            >
              {t('edit.proMode')}
            </span>
            <Switch
              checked={proChecked}
              onCheckedChange={onToggleEditMode}
              disabled={!canEdit && mode !== 'edit'}
              aria-label={proChecked ? t('stage.doneEditing') : t('stage.editCourse')}
              className={PRO_SWITCH_CLASS}
            />
          </label>
        )}

        {/* Export / Download — lives to the right of the Pro Switch.
          Not a settings function so it does not belong inside the
          settings pill; kept as a separate sibling sitting between the
          Pro Switch and the right edge of the chrome. */}
        <DropdownMenu modal={false} open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              disabled={!canExport || anyExporting}
              title={anyExporting ? t('export.exporting') : exportLabel}
              className={cn(
                'shrink-0 size-8 flex items-center justify-center rounded-full transition-all',
                canExport && !anyExporting
                  ? 'text-icon hover:bg-card dark:hover:bg-subtle hover:text-fg hover:shadow-sm'
                  : 'text-icon-muted cursor-not-allowed opacity-50',
              )}
              aria-label={exportLabel}
            >
              {anyExporting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : videoRendering ? (
                // Persistent ring: video render runs in the background; keep it
                // visible on the button whether or not the menu is open.
                <CircularProgress value={videoRenderPercent} size={20} className="text-primary" />
              ) : (
                <Download className="w-4 h-4" />
              )}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={8} className="min-w-[240px]">
            {exportMenuItems}
          </DropdownMenuContent>
        </DropdownMenu>

        <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
        {videoExportEnabled && (
          <VideoExportDialog open={videoDialogOpen} onOpenChange={setVideoDialogOpen} />
        )}
      </div>
    );
  }

  // Self-contained spacing so the control cluster is identical regardless of
  // host. The playback Header (`gap-4`) and the edit CommandBar's trailing
  // slot (`gap-2`) would otherwise impose different inter-control spacing on
  // these fragment children, making the pill/switch/export cluster visibly
  // shift width and position across the mode swap. A fixed internal gap keeps
  // the cluster pixel-stable; both hosts pad to `px-8`, so the right edge
  // anchors identically too.
  return (
    <div className={cn('flex items-center', compact ? 'gap-2 sm:gap-3' : 'gap-4')}>
      {showGlobalControls ? (
        <div
          className={cn(
            'shrink-0 flex items-center gap-1 backdrop-blur-md shadow-sm rounded-full',
            compact
              ? 'bg-subtle/70 dark:bg-card/70 border border-line/60 dark:border-line/60 px-1.5 py-1'
              : 'bg-white/60 dark:bg-card/60 border border-line/50 dark:border-line/50 px-2 py-1.5',
          )}
        >
          {/* Language — Radix DropdownMenu so its menu portals to body
            and never gets clipped by an ancestor's overflow-hidden. */}
          <LanguageSwitcher />

          {/* Theme — same Portal-backed DropdownMenu pattern. Non-modal keeps
            Radix from body scroll-locking a fixed-height classroom layout. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                className="p-2 rounded-full text-fg-tertiary hover:bg-white dark:hover:bg-subtle hover:text-fg dark:hover:text-fg hover:shadow-sm transition-all group"
                aria-label={t('settings.theme')}
              >
                {theme === 'light' && <Sun className="w-4 h-4" />}
                {theme === 'dark' && <Moon className="w-4 h-4" />}
                {theme === 'system' && <Monitor className="w-4 h-4" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={8} className="min-w-[140px]">
              <DropdownMenuItem
                onSelect={() => setTheme('light')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'light' &&
                    'bg-primary-1 dark:bg-primary-10/20 text-accent-text dark:text-accent-text',
                )}
              >
                <Sun className="w-4 h-4" />
                {t('settings.themeOptions.light')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('dark')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'dark' &&
                    'bg-primary-1 dark:bg-primary-10/20 text-accent-text dark:text-accent-text',
                )}
              >
                <Moon className="w-4 h-4" />
                {t('settings.themeOptions.dark')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setTheme('system')}
                className={cn(
                  'cursor-pointer gap-2',
                  theme === 'system' &&
                    'bg-primary-1 dark:bg-primary-10/20 text-accent-text dark:text-accent-text',
                )}
              >
                <Monitor className="w-4 h-4" />
                {t('settings.themeOptions.system')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Settings */}
          <button
            onClick={() => setSettingsOpen(true)}
            className="p-2 rounded-full text-fg-tertiary hover:bg-white dark:hover:bg-subtle hover:text-fg dark:hover:text-fg hover:shadow-sm transition-all group"
            aria-label={t('settings.title')}
          >
            <Settings className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" />
          </button>
        </div>
      ) : null}

      {/* Edit Switch — toggle property: on/off both clickable, not a
          one-way "Done" button. Disabled only when the current scene
          can't be entered (pending/generating/etc.). Fades in with its
          host bar on the mode swap (no cross-bar layoutId morph: the
          playback Header and edit CommandBar have different left-side
          widths, so morphing made the pill visibly drift). Where the
          workbench is part of the build, the control is its Learn | Edit
          switch instead, followed by the way into the workspace. */}
      {makeOwnCourseHref ? (
        <Link
          href={makeOwnCourseHref}
          data-testid="classroom-make-own-course"
          title={t('stage.makeOwnCourseHint')}
          aria-label={t('stage.makeOwnCourse')}
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-lg border text-[13px] font-medium transition-colors',
            'border-accent-line/70 dark:border-accent-line/40 text-accent-text dark:text-accent-text',
            'hover:bg-primary-1 dark:hover:bg-primary-6/10 hover:border-accent-line dark:hover:border-accent-line/70',
            compact ? 'h-8 px-2 sm:px-2.5' : 'h-9 px-2 sm:px-3',
          )}
        >
          <Sparkles className="size-4 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline whitespace-nowrap">{t('stage.makeOwnCourse')}</span>
        </Link>
      ) : null}
      {workbenchControls ? exportMenu : null}
      {workbenchCluster}
      {onToggleEditMode && !workbenchControls && (
        <label
          className={cn(
            'shrink-0 inline-flex items-center gap-2.5 rounded-full border shadow-sm transition-colors duration-200',
            'bg-white/60 dark:bg-card/60 backdrop-blur-md',
            compact ? 'h-8 px-2.5' : 'h-9 px-3',
            editChecked
              ? 'border-accent-line/60 dark:border-accent-line/60'
              : 'border-line/50 dark:border-line/50',
            editDisabled
              ? 'opacity-60 cursor-not-allowed'
              : 'cursor-pointer hover:border-accent-line/60 dark:hover:border-accent-line/50',
          )}
          // When disabled (e.g. the course-complete placeholder), explain why
          // on hover and point the user to a real scene instead of a bare
          // "Edit course" label they can't act on.
          title={
            editDisabled
              ? t('stage.editDisabledHint')
              : editChecked
                ? t('stage.doneEditing')
                : t('stage.editCourse')
          }
        >
          <span
            className={cn(
              'text-[11px] font-bold uppercase tracking-[0.14em] tabular-nums select-none transition-colors duration-200',
              editChecked ? 'text-accent-text dark:text-accent-text' : 'text-fg-tertiary',
            )}
          >
            {t('edit.proMode')}
          </span>
          <Switch
            checked={editChecked}
            onCheckedChange={onToggleEditMode}
            disabled={editDisabled}
            aria-label={editChecked ? t('stage.doneEditing') : t('stage.editCourse')}
            className="data-[state=checked]:bg-primary-7 dark:data-[state=checked]:bg-primary-6"
          />
        </label>
      )}

      {workbenchControls ? null : exportMenu}

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      {videoExportEnabled && (
        <VideoExportDialog open={videoDialogOpen} onOpenChange={setVideoDialogOpen} />
      )}
    </div>
  );
}

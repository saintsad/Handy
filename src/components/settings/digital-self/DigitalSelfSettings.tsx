import React, { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import Markdown from "react-markdown";
import {
  Brain,
  Check,
  Copy,
  FolderOpen,
  MessageSquare,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  commands,
  events,
  type DigitalSelfOverview,
  type VoiceLogEntry,
} from "@/bindings";
import { useSettings } from "@/hooks/useSettings";
import { notify } from "@/stores/noticeStore";
import { formatDateTime } from "@/utils/dateFormat";
import Badge from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { SettingContainer } from "../../ui/SettingContainer";
import { SettingsGroup } from "../../ui/SettingsGroup";
import { Textarea } from "../../ui/Textarea";
import { ToggleSwitch } from "../../ui/ToggleSwitch";
import { ShortcutInput } from "../ShortcutInput";
import { copyToClipboard } from "../history/clipboard";

const LOGS_PAGE_SIZE = 30;

export const DigitalSelfSettings: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { getSetting, updateSetting, isUpdating } = useSettings();

  const [overview, setOverview] = useState<DigitalSelfOverview | null>(null);
  const [logs, setLogs] = useState<VoiceLogEntry[]>([]);
  const [totalLogsCount, setTotalLogsCount] = useState(0);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loading, setLoading] = useState(true);

  const [personaDraft, setPersonaDraft] = useState("");
  const [editingPersona, setEditingPersona] = useState(false);
  const [savingPersona, setSavingPersona] = useState(false);
  const [copiedPersona, setCopiedPersona] = useState(false);

  const [synthesizing, setSynthesizing] = useState(false);
  const [showPromptEditor, setShowPromptEditor] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");

  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<string>("all");
  const [onlyPending, setOnlyPending] = useState(false);
  const [copiedLogId, setCopiedLogId] = useState<number | null>(null);

  const autoCapture = getSetting("digital_self_auto_capture") ?? true;
  const customDir = getSetting("digital_self_custom_dir") ?? null;
  const synthesisPromptSetting =
    getSetting("digital_self_synthesis_prompt") ?? "";

  useEffect(() => {
    setPromptDraft(synthesisPromptSetting);
  }, [synthesisPromptSetting]);

  const loadOverview = useCallback(async () => {
    const res = await commands.getDigitalSelfOverview();
    if (res.status === "ok") {
      setOverview(res.data);
      setPersonaDraft(res.data.persona_markdown);
    } else {
      notify({ title: res.error });
    }
  }, []);

  const loadLogs = useCallback(
    async (reset: boolean, currentOffset: number) => {
      const offset = reset ? 0 : currentOffset;
      const res = await commands.getVoiceLogs(
        searchQuery.trim() || null,
        modeFilter === "all" ? null : modeFilter,
        onlyPending,
        LOGS_PAGE_SIZE,
        offset,
      );
      if (res.status === "ok") {
        setTotalLogsCount(res.data.total_count);
        setHasMoreLogs(res.data.has_more);
        if (reset) {
          setLogs(res.data.entries);
        } else {
          setLogs((prev) => [...prev, ...res.data.entries]);
        }
      } else {
        notify({ title: res.error });
      }
    },
    [searchQuery, modeFilter, onlyPending],
  );

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      setLoading(true);
      await Promise.all([loadOverview(), loadLogs(true, 0)]);
      if (mounted) setLoading(false);
    };
    init();
    return () => {
      mounted = false;
    };
  }, [loadOverview, loadLogs]);

  useEffect(() => {
    const unlistenPromise = events.digitalSelfUpdatePayload.listen(() => {
      void loadOverview();
      void loadLogs(true, 0);
    });
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, [loadOverview, loadLogs]);

  const handleSynthesize = async () => {
    if (synthesizing) return;
    setSynthesizing(true);
    try {
      const res = await commands.synthesizeDigitalSelf();
      if (res.status === "ok") {
        setPersonaDraft(res.data.persona_markdown);
        notify({
          title: t("settings.digitalSelf.synthesisSuccess", {
            count: res.data.synthesis.log_count,
          }),
        });
        await Promise.all([loadOverview(), loadLogs(true, 0)]);
      } else {
        notify({ title: res.error });
      }
    } finally {
      setSynthesizing(false);
    }
  };

  const handleSavePersona = async () => {
    setSavingPersona(true);
    try {
      const res = await commands.savePersonaMarkdown(personaDraft);
      if (res.status === "ok") {
        setEditingPersona(false);
        notify({ title: t("settings.digitalSelf.personaSaved") });
        await loadOverview();
      } else {
        notify({ title: res.error });
      }
    } finally {
      setSavingPersona(false);
    }
  };

  const handleCopyPersona = async () => {
    const text = overview?.persona_markdown || personaDraft;
    if (await copyToClipboard(text)) {
      setCopiedPersona(true);
      setTimeout(() => setCopiedPersona(false), 1800);
    }
  };

  const handlePickDirectory = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });
      if (typeof selected === "string" && selected.trim()) {
        await updateSetting("digital_self_custom_dir", selected);
        await loadOverview();
      }
    } catch (e) {
      notify({ title: String(e) });
    }
  };

  const handleResetDirectory = async () => {
    await updateSetting("digital_self_custom_dir", null);
    await loadOverview();
  };

  const handleSavePrompt = async () => {
    await updateSetting("digital_self_synthesis_prompt", promptDraft);
    setShowPromptEditor(false);
    notify({ title: t("settings.digitalSelf.promptSaved") });
  };

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim() || asking) return;
    setAsking(true);
    try {
      const res = await commands.askDigitalSelf(question);
      if (res.status === "ok") {
        setAnswer(res.data);
      } else {
        notify({ title: res.error });
      }
    } finally {
      setAsking(false);
    }
  };

  const handleDeleteLog = async (id: number) => {
    const res = await commands.deleteVoiceLog(id);
    if (res.status === "error") {
      notify({ title: res.error });
    }
  };

  const handleCopyLog = async (entry: VoiceLogEntry) => {
    const text = entry.processed_text || entry.raw_text;
    if (await copyToClipboard(text)) {
      setCopiedLogId(entry.id);
      setTimeout(() => setCopiedLogId(null), 1500);
    }
  };

  const modeLabel = (mode: VoiceLogEntry["mode"]) => {
    switch (mode) {
      case "thought_capture":
        return t("settings.digitalSelf.modes.thoughtCapture");
      case "post_process":
        return t("settings.digitalSelf.modes.postProcess");
      default:
        return t("settings.digitalSelf.modes.dictation");
    }
  };

  return (
    <div className="max-w-3xl w-full mx-auto space-y-6 pb-8">
      {/* Capture & Storage Settings */}
      <SettingsGroup title={t("settings.digitalSelf.captureGroupTitle")}>
        <ShortcutInput
          shortcutId="capture_thought"
          descriptionMode="tooltip"
          grouped={true}
        />
        <ToggleSwitch
          checked={autoCapture}
          onChange={(checked) =>
            void updateSetting("digital_self_auto_capture", checked)
          }
          isUpdating={isUpdating("digital_self_auto_capture")}
          label={t("settings.digitalSelf.autoCapture.title")}
          description={t("settings.digitalSelf.autoCapture.description")}
          descriptionMode="tooltip"
          grouped={true}
        />
        <SettingContainer
          title={t("settings.digitalSelf.storageDir.title")}
          description={t("settings.digitalSelf.storageDir.description")}
          descriptionMode="tooltip"
          grouped={true}
          layout="stacked"
        >
          <div className="flex flex-col gap-2">
            <div className="text-xs font-mono text-ink-2 bg-wash border border-line rounded-md px-3 py-2 break-all">
              {overview?.export_dir || customDir || "..."}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handlePickDirectory()}
              >
                {t("settings.digitalSelf.storageDir.choose")}
              </Button>
              {customDir && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleResetDirectory()}
                  className="flex items-center gap-1"
                >
                  <RotateCcw width={13} height={13} />
                  <span>{t("settings.digitalSelf.storageDir.reset")}</span>
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void commands.openDigitalSelfDir()}
                className="flex items-center gap-1"
              >
                <FolderOpen width={13} height={13} />
                <span>{t("settings.digitalSelf.storageDir.open")}</span>
              </Button>
            </div>
          </div>
        </SettingContainer>
      </SettingsGroup>

      {/* Digital Self Overview & Synthesis */}
      <SettingsGroup title={t("settings.digitalSelf.profileGroupTitle")}>
        <div className="px-4 py-3 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.stats.totalLogs")}
              </div>
              <div className="text-lg font-semibold">
                {overview?.total_logs ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.stats.pending")}
              </div>
              <div className="text-lg font-semibold text-logo-primary">
                {overview?.pending_logs ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.stats.totalWords")}
              </div>
              <div className="text-lg font-semibold">
                {overview?.total_words ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.stats.syntheses")}
              </div>
              <div className="text-lg font-semibold">
                {overview?.synthesis_count ?? 0}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={synthesizing || (overview?.pending_logs ?? 0) === 0}
                onClick={() => void handleSynthesize()}
                className="flex items-center gap-1.5"
              >
                <Sparkles width={14} height={14} />
                <span>
                  {synthesizing
                    ? t("settings.digitalSelf.synthesizing")
                    : t("settings.digitalSelf.synthesizeButton", {
                        count: overview?.pending_logs ?? 0,
                      })}
                </span>
              </Button>

              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyPersona()}
                className="flex items-center gap-1.5"
              >
                {copiedPersona ? (
                  <Check width={14} height={14} />
                ) : (
                  <Copy width={14} height={14} />
                )}
                <span>
                  {copiedPersona
                    ? t("settings.digitalSelf.copied")
                    : t("settings.digitalSelf.copyPersona")}
                </span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowPromptEditor((v) => !v)}
              >
                {t("settings.digitalSelf.customizePrompt")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setEditingPersona((v) => !v)}
              >
                {editingPersona
                  ? t("settings.digitalSelf.previewPersona")
                  : t("settings.digitalSelf.editPersona")}
              </Button>
            </div>
          </div>

          {showPromptEditor && (
            <div className="space-y-2 rounded-lg border border-line bg-wash p-3">
              <div className="text-xs font-medium text-ink-2">
                {t("settings.digitalSelf.promptEditorLabel")}
              </div>
              <Textarea
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                className="w-full min-h-[140px] font-normal"
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPromptDraft(synthesisPromptSetting);
                    setShowPromptEditor(false);
                  }}
                >
                  {t("settings.digitalSelf.cancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleSavePrompt()}
                >
                  {t("settings.digitalSelf.savePrompt")}
                </Button>
              </div>
            </div>
          )}

          {editingPersona ? (
            <div className="space-y-2">
              <Textarea
                value={personaDraft}
                onChange={(e) => setPersonaDraft(e.target.value)}
                className="w-full min-h-[260px] font-mono text-xs font-normal"
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPersonaDraft(overview?.persona_markdown || "");
                    setEditingPersona(false);
                  }}
                >
                  {t("settings.digitalSelf.cancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={savingPersona}
                  onClick={() => void handleSavePersona()}
                  className="flex items-center gap-1.5"
                >
                  <Save width={13} height={13} />
                  <span>{t("settings.digitalSelf.savePersona")}</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-line bg-wash p-4 text-sm prose prose-sm max-w-none leading-relaxed">
              <Markdown>
                {overview?.persona_markdown ||
                  t("settings.digitalSelf.emptyPersona")}
              </Markdown>
            </div>
          )}
        </div>
      </SettingsGroup>

      {/* Ask Your Digital Self */}
      <SettingsGroup title={t("settings.digitalSelf.askGroupTitle")}>
        <div className="px-4 py-3 space-y-3">
          <form onSubmit={(e) => void handleAsk(e)} className="flex gap-2">
            <Input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={t("settings.digitalSelf.askPlaceholder")}
              className="flex-1 font-normal"
            />
            <Button
              type="submit"
              variant="primary"
              size="md"
              disabled={asking || !question.trim()}
              className="flex items-center gap-1.5 shrink-0"
            >
              <MessageSquare width={14} height={14} />
              <span>
                {asking
                  ? t("settings.digitalSelf.asking")
                  : t("settings.digitalSelf.askButton")}
              </span>
            </Button>
          </form>
          {answer && (
            <div className="rounded-lg border border-line bg-wash p-3 text-sm leading-relaxed">
              <Markdown>{answer}</Markdown>
            </div>
          )}
        </div>
      </SettingsGroup>

      {/* Recent Synthesis Digests */}
      {overview && overview.recent_syntheses.length > 0 && (
        <SettingsGroup title={t("settings.digitalSelf.digestsGroupTitle")}>
          <div className="divide-y divide-line">
            {overview.recent_syntheses.map((s) => (
              <div key={s.id} className="px-4 py-3 space-y-2">
                <div className="flex items-center justify-between text-xs text-ink-3">
                  <span className="font-medium text-text">
                    {formatDateTime(String(s.created_at), i18n.language)}
                  </span>
                  <span>
                    {t("settings.digitalSelf.digestMeta", {
                      count: s.log_count,
                      model: s.model_name,
                    })}
                  </span>
                </div>
                <div className="text-sm leading-relaxed">
                  <Markdown>{s.digest_markdown}</Markdown>
                </div>
              </div>
            ))}
          </div>
        </SettingsGroup>
      )}

      {/* Permanent Voice Logs */}
      <SettingsGroup title={t("settings.digitalSelf.logsGroupTitle")}>
        <div className="px-4 py-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search
                width={14}
                height={14}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3"
              />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("settings.digitalSelf.searchPlaceholder")}
                className="w-full pl-8 font-normal"
              />
            </div>

            <select
              value={modeFilter}
              onChange={(e) => setModeFilter(e.target.value)}
              className="px-2.5 py-2 text-xs font-medium bg-wash border border-line-strong rounded-md"
            >
              <option value="all">
                {t("settings.digitalSelf.filters.allModes")}
              </option>
              <option value="thought_capture">
                {t("settings.digitalSelf.modes.thoughtCapture")}
              </option>
              <option value="dictation">
                {t("settings.digitalSelf.modes.dictation")}
              </option>
              <option value="post_process">
                {t("settings.digitalSelf.modes.postProcess")}
              </option>
            </select>

            <Button
              variant={onlyPending ? "primary-soft" : "secondary"}
              size="sm"
              onClick={() => setOnlyPending((v) => !v)}
            >
              {t("settings.digitalSelf.filters.pendingOnly")}
            </Button>
          </div>

          <div className="text-xs text-ink-3">
            {t("settings.digitalSelf.showingLogs", { count: totalLogsCount })}
          </div>
        </div>

        {loading ? (
          <div className="px-4 py-6 text-center text-sm text-ink-3">
            {t("settings.digitalSelf.loading")}
          </div>
        ) : logs.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-ink-3 flex flex-col items-center gap-2">
            <Brain width={24} height={24} className="opacity-50" />
            <span>{t("settings.digitalSelf.emptyLogs")}</span>
          </div>
        ) : (
          <div className="divide-y divide-line">
            {logs.map((entry) => (
              <div key={entry.id} className="px-4 py-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-3">
                    <span className="font-medium text-ink-2">
                      {entry.local_date} {entry.local_time}
                    </span>
                    <Badge variant="secondary">{modeLabel(entry.mode)}</Badge>
                    {entry.active_app && (
                      <Badge variant="secondary">{entry.active_app}</Badge>
                    )}
                    {entry.synthesized && (
                      <Badge variant="primary">
                        {t("settings.digitalSelf.synthesizedBadge")}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleCopyLog(entry)}
                      title={t("settings.digitalSelf.copyLog")}
                      className="p-1 text-ink-3 hover:text-logo-primary transition-colors cursor-pointer"
                    >
                      {copiedLogId === entry.id ? (
                        <Check width={14} height={14} />
                      ) : (
                        <Copy width={14} height={14} />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteLog(entry.id)}
                      title={t("settings.digitalSelf.deleteLog")}
                      className="p-1 text-ink-3 hover:text-error transition-colors cursor-pointer"
                    >
                      <Trash2 width={14} height={14} />
                    </button>
                  </div>
                </div>
                <p className="text-sm whitespace-pre-wrap select-text">
                  {entry.processed_text || entry.raw_text}
                </p>
                {entry.processed_text &&
                  entry.processed_text !== entry.raw_text && (
                    <p className="text-xs text-ink-3 italic select-text">
                      {entry.raw_text}
                    </p>
                  )}
              </div>
            ))}
          </div>
        )}

        {hasMoreLogs && (
          <div className="px-4 py-3 flex justify-center border-t border-line">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadLogs(false, logs.length)}
            >
              {t("settings.digitalSelf.loadMore")}
            </Button>
          </div>
        )}
      </SettingsGroup>
    </div>
  );
};

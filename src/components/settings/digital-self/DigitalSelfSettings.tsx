import React, { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import Markdown from "react-markdown";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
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
  type MemoryTier,
  type ServerHealthStatus,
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
import { PostProcessingSettingsApi } from "../PostProcessingSettingsApi";
import { ShortcutInput } from "../ShortcutInput";
import { copyToClipboard } from "../history/clipboard";

const LOGS_PAGE_SIZE = 30;
const AUTO_SYNTHESIZE_OPTIONS = [0, 5, 10, 20] as const;

const SHORT_TERM_PRESETS = [
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
] as const;

const EMBEDDING_PRESETS = [
  "gemini-embedding-2",
  "gemini-embedding-001",
] as const;

const CONSOLIDATION_PRESETS = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-4-carbon",
  "gemini-4-neon",
] as const;

interface ModelRoleRowProps {
  title: string;
  description: string;
  value: string;
  presets: readonly string[];
  placeholder: string;
  disabled?: boolean;
  onSave: (model: string) => void;
}

const ModelRoleRow: React.FC<ModelRoleRowProps> = ({
  title,
  description,
  value,
  presets,
  placeholder,
  disabled = false,
  onSave,
}) => {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <SettingContainer
      title={title}
      description={description}
      descriptionMode="tooltip"
      grouped={true}
      layout="stacked"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap gap-1.5">
          {presets.map((preset) => {
            const selected = draft.trim() === preset;
            return (
              <Button
                key={preset}
                type="button"
                variant={selected ? "primary-soft" : "secondary"}
                size="sm"
                disabled={disabled}
                onClick={() => {
                  setDraft(preset);
                  onSave(preset);
                }}
              >
                {preset}
              </Button>
            );
          })}
        </div>
        <Input
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            const cleaned = draft.trim();
            if (cleaned && cleaned !== value) {
              onSave(cleaned);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const cleaned = draft.trim();
              if (cleaned) {
                onSave(cleaned);
              }
            }
          }}
          className="w-full font-mono text-xs"
        />
      </div>
    </SettingContainer>
  );
};

export const DigitalSelfSettings: React.FC = () => {
  const { t, i18n } = useTranslation();
  const {
    settings,
    getSetting,
    updateSetting,
    setPostProcessProvider,
    isUpdating,
  } = useSettings();

  const [overview, setOverview] = useState<DigitalSelfOverview | null>(null);
  const [logs, setLogs] = useState<VoiceLogEntry[]>([]);
  const [totalLogsCount, setTotalLogsCount] = useState(0);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showLlmConfig, setShowLlmConfig] = useState(false);

  const [personaDraft, setPersonaDraft] = useState("");
  const [editingPersona, setEditingPersona] = useState(false);
  const [savingPersona, setSavingPersona] = useState(false);
  const [copiedPersona, setCopiedPersona] = useState(false);
  const [copiedUniversal, setCopiedUniversal] = useState(false);

  const [synthesizing, setSynthesizing] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [showPromptEditor, setShowPromptEditor] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");

  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<string>("all");
  const [onlyPending, setOnlyPending] = useState(true);
  const [copiedLogId, setCopiedLogId] = useState<number | null>(null);

  const autoCapture = getSetting("digital_self_auto_capture") ?? true;
  const autoExtract = getSetting("digital_self_auto_extract") ?? true;
  const shortTermModel =
    getSetting("digital_self_short_term_model") ?? "gemini-3.5-flash-lite";
  const embeddingModel =
    getSetting("digital_self_embedding_model") ?? "gemini-embedding-2";
  const consolidationModel =
    getSetting("digital_self_consolidation_model") ?? "gemini-4-carbon";
  const rankWVector = getSetting("digital_self_rank_w_vector") ?? 0.5;
  const rankWRecency = getSetting("digital_self_rank_w_recency") ?? 0.3;
  const rankWImportance = getSetting("digital_self_rank_w_importance") ?? 0.2;

  const [wVecDraft, setWVecDraft] = useState(rankWVector);
  const [wRecDraft, setWRecDraft] = useState(rankWRecency);
  const [wImpDraft, setWImpDraft] = useState(rankWImportance);

  const customDir = getSetting("digital_self_custom_dir") ?? null;
  const autoSynthesizeEvery =
    getSetting("digital_self_auto_synthesize_every") ?? 0;
  const synthesisPromptSetting =
    getSetting("digital_self_synthesis_prompt") ?? "";

  const serverEnabled = getSetting("digital_self_server_enabled") ?? false;
  const serverUrlSetting =
    getSetting("digital_self_server_url") ?? "http://127.0.0.1:8790";
  const serverTokenSetting = getSetting("digital_self_server_token") ?? "";
  const serverDeviceIdSetting = getSetting("digital_self_device_id") ?? "";

  const [serverUrlDraft, setServerUrlDraft] = useState(serverUrlSetting);
  const [serverTokenDraft, setServerTokenDraft] = useState(serverTokenSetting);
  const [serverDeviceIdDraft, setServerDeviceIdDraft] = useState(
    serverDeviceIdSetting,
  );
  const [testingServer, setTestingServer] = useState(false);
  const [syncingServer, setSyncingServer] = useState(false);
  const [serverStatus, setServerStatus] = useState<ServerHealthStatus | null>(
    null,
  );
  const [localUnsyncedCount, setLocalUnsyncedCount] = useState<number>(0);

  useEffect(() => {
    setServerUrlDraft(serverUrlSetting);
  }, [serverUrlSetting]);

  useEffect(() => {
    setServerTokenDraft(serverTokenSetting);
  }, [serverTokenSetting]);

  useEffect(() => {
    setServerDeviceIdDraft(serverDeviceIdSetting);
  }, [serverDeviceIdSetting]);

  useEffect(() => {
    setWVecDraft(rankWVector);
    setWRecDraft(rankWRecency);
    setWImpDraft(rankWImportance);
  }, [rankWVector, rankWRecency, rankWImportance]);

  const activeProviderId = settings?.post_process_provider_id ?? "openai";
  const activeProvider = settings?.post_process_providers?.find(
    (p) => p.id === activeProviderId,
  );
  const activeModel = settings?.post_process_models?.[activeProviderId] ?? "";
  const activeApiKey =
    settings?.post_process_api_keys?.[activeProviderId] ?? "";
  const needsApiKey =
    activeProviderId !== "apple_intelligence" &&
    activeProviderId !== "custom" &&
    !activeApiKey.trim();

  useEffect(() => {
    setPromptDraft(synthesisPromptSetting);
  }, [synthesisPromptSetting]);

  const loadOverview = useCallback(async () => {
    const [res, unsyncedRes] = await Promise.all([
      commands.getDigitalSelfOverview(),
      commands.getDigitalSelfLocalUnsyncedCount(),
    ]);
    if (unsyncedRes.status === "ok") {
      setLocalUnsyncedCount(unsyncedRes.data);
    }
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

  const handleCopyUniversalContext = async () => {
    const text =
      overview?.universal_ai_context ||
      overview?.persona_markdown ||
      personaDraft;
    if (await copyToClipboard(text)) {
      setCopiedUniversal(true);
      setTimeout(() => setCopiedUniversal(false), 1800);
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
        await Promise.all([loadOverview(), loadLogs(true, 0)]);
      }
    } catch (e) {
      notify({ title: String(e) });
    }
  };

  const handleResetDirectory = async () => {
    await updateSetting("digital_self_custom_dir", null);
    await Promise.all([loadOverview(), loadLogs(true, 0)]);
  };

  const handleSavePrompt = async () => {
    await updateSetting("digital_self_synthesis_prompt", promptDraft);
    setShowPromptEditor(false);
    notify({ title: t("settings.digitalSelf.promptSaved") });
  };

  const handleUseGeminiQuick = async () => {
    await setPostProcessProvider("gemini");
    setShowLlmConfig(true);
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

  const handleSaveWeights = async () => {
    const res = await commands.updateDigitalSelfRankingWeights(
      wVecDraft,
      wRecDraft,
      wImpDraft,
    );
    if (res.status === "ok") {
      notify({ title: t("settings.digitalSelf.ranking.weightsSaved") });
    } else {
      notify({ title: res.error });
    }
  };

  const handleBackfillMemories = async () => {
    if (backfilling) return;
    setBackfilling(true);
    try {
      const res = await commands.backfillDigitalSelfMemories(50);
      if (res.status === "ok") {
        notify({
          title: t("settings.digitalSelf.memoryStats.backfillDone", {
            processed: res.data.processed_count,
            embedded: res.data.embedded_count,
          }),
        });
        await Promise.all([loadOverview(), loadLogs(true, 0)]);
      } else {
        notify({ title: res.error });
      }
    } finally {
      setBackfilling(false);
    }
  };

  const persistServerFields = async () => {
    await Promise.all([
      updateSetting("digital_self_server_url", serverUrlDraft.trim()),
      updateSetting("digital_self_server_token", serverTokenDraft.trim()),
      updateSetting("digital_self_device_id", serverDeviceIdDraft.trim()),
    ]);
  };

  const handleToggleServerEnabled = async (enabled: boolean) => {
    if (enabled) {
      await persistServerFields();
    }
    await updateSetting("digital_self_server_enabled", enabled);
    await Promise.all([loadOverview(), loadLogs(true, 0)]);
  };

  const handleSaveServerConfig = async () => {
    await persistServerFields();
    notify({ title: t("settings.digitalSelf.server.saved") });
    if (serverEnabled) {
      await Promise.all([loadOverview(), loadLogs(true, 0)]);
    }
  };

  const handleTestServer = async () => {
    if (testingServer) return;
    setTestingServer(true);
    try {
      await persistServerFields();
      const res = await commands.testDigitalSelfServer(
        serverUrlDraft.trim(),
        serverTokenDraft.trim(),
      );
      if (res.status === "ok") {
        setServerStatus(res.data);
        notify({
          title: t("settings.digitalSelf.server.connectedSummary", {
            provider: res.data.llm_provider,
            logs: res.data.total_logs,
            memories: res.data.total_memories,
          }),
        });
      } else {
        setServerStatus(null);
        notify({ title: res.error });
      }
    } finally {
      setTestingServer(false);
    }
  };

  const handleSyncLocalToServer = async () => {
    if (syncingServer) return;
    setSyncingServer(true);
    try {
      await persistServerFields();
      const res = await commands.syncDigitalSelfToServer();
      if (res.status === "ok") {
        setLocalUnsyncedCount(res.data.remaining_unsynced);
        notify({
          title: t("settings.digitalSelf.server.syncDone", {
            uploaded: res.data.uploaded,
            duplicates: res.data.duplicates,
          }),
        });
        await Promise.all([loadOverview(), loadLogs(true, 0)]);
      } else {
        notify({ title: res.error });
      }
    } finally {
      setSyncingServer(false);
    }
  };

  const tierLabel = (tier: MemoryTier) => {
    switch (tier) {
      case "core":
        return t("settings.digitalSelf.memoryStats.tierCore");
      case "volatile":
        return t("settings.digitalSelf.memoryStats.tierVolatile");
      default:
        return t("settings.digitalSelf.memoryStats.tierStandard");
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

  const profile = overview?.standard_profile;
  const hasStandardProfile =
    Boolean(profile?.identity_summary?.trim()) ||
    (profile?.interests?.length ?? 0) > 0 ||
    (profile?.values?.length ?? 0) > 0 ||
    (profile?.active_projects?.length ?? 0) > 0;

  return (
    <div className="max-w-3xl w-full mx-auto space-y-6 pb-8">
      {/* Optional Home Server Unified Sync */}
      <SettingsGroup title={t("settings.digitalSelf.server.groupTitle")}>
        <ToggleSwitch
          checked={serverEnabled}
          onChange={(checked) => void handleToggleServerEnabled(checked)}
          isUpdating={isUpdating("digital_self_server_enabled")}
          label={t("settings.digitalSelf.server.enableTitle")}
          description={t("settings.digitalSelf.server.enableDescription")}
          descriptionMode="tooltip"
          grouped={true}
        />
        <SettingContainer
          title={t("settings.digitalSelf.server.urlTitle")}
          description={t("settings.digitalSelf.server.urlDescription")}
          descriptionMode="tooltip"
          grouped={true}
          layout="stacked"
        >
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Input
                value={serverUrlDraft}
                onChange={(e) => setServerUrlDraft(e.target.value)}
                placeholder={t("settings.digitalSelf.server.urlPlaceholder")}
                className="w-full font-mono text-xs"
              />
              <Input
                type="password"
                value={serverTokenDraft}
                onChange={(e) => setServerTokenDraft(e.target.value)}
                placeholder={t("settings.digitalSelf.server.tokenPlaceholder")}
                className="w-full font-mono text-xs"
              />
            </div>
            <Input
              value={serverDeviceIdDraft}
              onChange={(e) => setServerDeviceIdDraft(e.target.value)}
              placeholder={t("settings.digitalSelf.server.deviceIdPlaceholder")}
              className="w-full font-mono text-xs"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={serverEnabled ? "primary" : "secondary"}>
                  {serverEnabled
                    ? t("settings.digitalSelf.server.modeUnified")
                    : t("settings.digitalSelf.server.modeLocal")}
                </Badge>
                {serverStatus && (
                  <span className="text-xs text-ink-3">
                    {t("settings.digitalSelf.server.connectedSummary", {
                      provider: serverStatus.llm_provider,
                      logs: serverStatus.total_logs,
                      memories: serverStatus.total_memories,
                    })}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleSaveServerConfig()}
                >
                  {t("settings.digitalSelf.server.saveButton")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={testingServer || !serverUrlDraft.trim()}
                  onClick={() => void handleTestServer()}
                >
                  {testingServer
                    ? t("settings.digitalSelf.server.testingButton")
                    : t("settings.digitalSelf.server.testButton")}
                </Button>
                <Button
                  variant="primary-soft"
                  size="sm"
                  disabled={syncingServer || !serverEnabled}
                  onClick={() => void handleSyncLocalToServer()}
                >
                  {syncingServer
                    ? t("settings.digitalSelf.server.syncingButton")
                    : t("settings.digitalSelf.server.syncButton", {
                        count: localUnsyncedCount,
                      })}
                </Button>
              </div>
            </div>
          </div>
        </SettingContainer>
      </SettingsGroup>

      {/* AI / Gemini Connection */}
      <SettingsGroup title={t("settings.digitalSelf.llmGroupTitle")}>
        <SettingContainer
          title={t("settings.digitalSelf.llmStatus.title")}
          description={t("settings.digitalSelf.llmStatus.description")}
          descriptionMode="tooltip"
          grouped={true}
          layout="stacked"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant={needsApiKey ? "secondary" : "primary"}>
                {activeProvider?.label || activeProviderId}
              </Badge>
              {activeModel && (
                <span className="font-mono text-ink-2">{activeModel}</span>
              )}
              {needsApiKey && (
                <span className="text-error">
                  {t("settings.digitalSelf.llmStatus.missingKey")}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {activeProviderId !== "gemini" && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleUseGeminiQuick()}
                >
                  {t("settings.digitalSelf.llmStatus.switchToGemini")}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowLlmConfig((v) => !v)}
                className="flex items-center gap-1"
              >
                <span>{t("settings.digitalSelf.llmStatus.configure")}</span>
                {showLlmConfig ? (
                  <ChevronUp width={14} height={14} />
                ) : (
                  <ChevronDown width={14} height={14} />
                )}
              </Button>
            </div>
          </div>
        </SettingContainer>
        {showLlmConfig && <PostProcessingSettingsApi />}
      </SettingsGroup>

      {/* 3-Tier Gemini Memory Pipeline & Time-Decay Weights */}
      <SettingsGroup title={t("settings.digitalSelf.pipelineGroupTitle")}>
        <ToggleSwitch
          checked={autoExtract}
          onChange={(checked) =>
            void updateSetting("digital_self_auto_extract", checked)
          }
          isUpdating={isUpdating("digital_self_auto_extract")}
          label={t("settings.digitalSelf.autoExtract.title")}
          description={t("settings.digitalSelf.autoExtract.description")}
          descriptionMode="tooltip"
          grouped={true}
        />
        <ModelRoleRow
          title={t("settings.digitalSelf.models.shortTermTitle")}
          description={t("settings.digitalSelf.models.shortTermDescription")}
          value={shortTermModel}
          presets={SHORT_TERM_PRESETS}
          placeholder={t("settings.digitalSelf.models.customPlaceholder")}
          disabled={isUpdating("digital_self_short_term_model")}
          onSave={(model) =>
            void updateSetting("digital_self_short_term_model", model)
          }
        />
        <ModelRoleRow
          title={t("settings.digitalSelf.models.embeddingTitle")}
          description={t("settings.digitalSelf.models.embeddingDescription")}
          value={embeddingModel}
          presets={EMBEDDING_PRESETS}
          placeholder={t("settings.digitalSelf.models.customPlaceholder")}
          disabled={isUpdating("digital_self_embedding_model")}
          onSave={(model) =>
            void updateSetting("digital_self_embedding_model", model)
          }
        />
        <ModelRoleRow
          title={t("settings.digitalSelf.models.consolidationTitle")}
          description={t(
            "settings.digitalSelf.models.consolidationDescription",
          )}
          value={consolidationModel}
          presets={CONSOLIDATION_PRESETS}
          placeholder={t("settings.digitalSelf.models.customPlaceholder")}
          disabled={isUpdating("digital_self_consolidation_model")}
          onSave={(model) =>
            void updateSetting("digital_self_consolidation_model", model)
          }
        />
        <SettingContainer
          title={t("settings.digitalSelf.ranking.title")}
          description={t("settings.digitalSelf.ranking.description")}
          descriptionMode="tooltip"
          grouped={true}
          layout="stacked"
        >
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="rounded-lg border border-line bg-wash px-3 py-2 text-xs space-y-1">
                <div className="flex justify-between text-ink-3">
                  <span>{t("settings.digitalSelf.ranking.vectorWeight")}</span>
                  <span className="font-mono text-text">
                    {wVecDraft.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={wVecDraft}
                  onChange={(e) => setWVecDraft(Number(e.target.value))}
                  className="w-full accent-logo-primary"
                />
              </label>
              <label className="rounded-lg border border-line bg-wash px-3 py-2 text-xs space-y-1">
                <div className="flex justify-between text-ink-3">
                  <span>{t("settings.digitalSelf.ranking.recencyWeight")}</span>
                  <span className="font-mono text-text">
                    {wRecDraft.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={wRecDraft}
                  onChange={(e) => setWRecDraft(Number(e.target.value))}
                  className="w-full accent-logo-primary"
                />
              </label>
              <label className="rounded-lg border border-line bg-wash px-3 py-2 text-xs space-y-1">
                <div className="flex justify-between text-ink-3">
                  <span>
                    {t("settings.digitalSelf.ranking.importanceWeight")}
                  </span>
                  <span className="font-mono text-text">
                    {wImpDraft.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={wImpDraft}
                  onChange={(e) => setWImpDraft(Number(e.target.value))}
                  className="w-full accent-logo-primary"
                />
              </label>
            </div>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleSaveWeights()}
              >
                {t("settings.digitalSelf.ranking.saveWeights")}
              </Button>
            </div>
          </div>
        </SettingContainer>
      </SettingsGroup>

      {/* Capture & Portable Storage Settings */}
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
          title={t("settings.digitalSelf.autoSynthesize.title")}
          description={t("settings.digitalSelf.autoSynthesize.description")}
          descriptionMode="tooltip"
          grouped={true}
        >
          <select
            value={autoSynthesizeEvery}
            disabled={isUpdating("digital_self_auto_synthesize_every")}
            onChange={(e) =>
              void updateSetting(
                "digital_self_auto_synthesize_every",
                Number(e.target.value),
              )
            }
            className="px-2.5 py-1.5 text-xs font-medium bg-wash border border-line-strong rounded-md"
          >
            {AUTO_SYNTHESIZE_OPTIONS.map((count) => (
              <option key={count} value={count}>
                {count === 0
                  ? t("settings.digitalSelf.autoSynthesize.off")
                  : t("settings.digitalSelf.autoSynthesize.everyN", { count })}
              </option>
            ))}
          </select>
        </SettingContainer>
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

      {/* Digital Self Overview, Standard Schema & Synthesis */}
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

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.memoryStats.coreMemories")}
              </div>
              <div className="text-sm font-semibold">
                {overview?.memory_stats?.core_count ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.memoryStats.standardMemories")}
              </div>
              <div className="text-sm font-semibold">
                {overview?.memory_stats?.standard_count ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.memoryStats.volatileMemories")}
              </div>
              <div className="text-sm font-semibold">
                {overview?.memory_stats?.volatile_count ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-line bg-wash px-3 py-2">
              <div className="text-xs text-ink-3">
                {t("settings.digitalSelf.memoryStats.embeddedCount")}
              </div>
              <div className="text-sm font-semibold">
                {overview?.memory_stats?.embedded_fragments ?? 0}
              </div>
            </div>
          </div>

          {(overview?.total_logs ?? 0) >
            (overview?.memory_stats?.embedded_fragments ?? 0) && (
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                disabled={backfilling}
                onClick={() => void handleBackfillMemories()}
                className="flex items-center gap-1.5"
              >
                <Cpu width={14} height={14} />
                <span>
                  {backfilling
                    ? t("settings.digitalSelf.memoryStats.backfilling")
                    : t("settings.digitalSelf.memoryStats.backfillButton", {
                        count:
                          (overview?.total_logs ?? 0) -
                          (overview?.memory_stats?.embedded_fragments ?? 0),
                      })}
                </span>
              </Button>
            </div>
          )}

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
                onClick={() => void handleCopyUniversalContext()}
                className="flex items-center gap-1.5"
              >
                {copiedUniversal ? (
                  <Check width={14} height={14} />
                ) : (
                  <Copy width={14} height={14} />
                )}
                <span>
                  {copiedUniversal
                    ? t("settings.digitalSelf.copied")
                    : t("settings.digitalSelf.copyUniversalContext")}
                </span>
              </Button>

              <Button
                variant="ghost"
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

          {hasStandardProfile && profile && (
            <div className="rounded-lg border border-line bg-wash p-3 space-y-2.5 text-xs">
              {profile.identity_summary && (
                <p className="text-sm text-text leading-relaxed">
                  {profile.identity_summary}
                </p>
              )}
              {(profile.interests?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink-3">
                    {t("settings.digitalSelf.standardLabels.interests")}
                  </span>
                  {profile.interests?.map((item, idx) => (
                    <Badge key={`int-${idx}`} variant="secondary">
                      {item}
                    </Badge>
                  ))}
                </div>
              )}
              {(profile.tastes_and_preferences?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink-3">
                    {t("settings.digitalSelf.standardLabels.tastes")}
                  </span>
                  {profile.tastes_and_preferences?.map((item, idx) => (
                    <Badge key={`taste-${idx}`} variant="secondary">
                      {item}
                    </Badge>
                  ))}
                </div>
              )}
              {(profile.active_projects?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink-3">
                    {t("settings.digitalSelf.standardLabels.projects")}
                  </span>
                  {profile.active_projects?.map((item, idx) => (
                    <Badge key={`proj-${idx}`} variant="primary">
                      {item}
                    </Badge>
                  ))}
                </div>
              )}
              {(overview?.core_memories?.length ?? 0) > 0 && (
                <div className="pt-1 border-t border-line space-y-1">
                  <div className="font-medium text-ink-3">
                    {t("settings.digitalSelf.memoryStats.corePanelTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {overview?.core_memories?.map((mem) => (
                      <Badge key={`core-${mem.id}`} variant="primary">
                        {mem.summary}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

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
                    {entry.memory && (
                      <>
                        <Badge
                          variant={
                            entry.memory.memory_tier === "core"
                              ? "primary"
                              : "secondary"
                          }
                        >
                          {tierLabel(entry.memory.memory_tier)}
                        </Badge>
                        <Badge variant="secondary">
                          {t(
                            "settings.digitalSelf.memoryStats.importanceBadge",
                            { score: entry.memory.importance },
                          )}
                        </Badge>
                        {entry.memory.has_embedding && (
                          <Badge variant="secondary">
                            {t(
                              "settings.digitalSelf.memoryStats.vectorIndexed",
                            )}
                          </Badge>
                        )}
                      </>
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

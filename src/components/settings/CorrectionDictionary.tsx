import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  FlaskConical,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  commands,
  events,
  type CandidateCategory,
  type CandidateConfidence,
  type CorrectionCandidate,
  type CorrectionEntry,
  type DictionaryPreviewResult,
  type DictionarySyncStatus,
  type MatchMode,
  type ReviewCandidate,
} from "@/bindings";
import { notify } from "@/stores/noticeStore";
import { isComposingKeyEvent } from "@/lib/utils/keyboard";
import Badge from "../ui/Badge";
import { Button } from "../ui/Button";
import { Dropdown, type DropdownOption } from "../ui/Dropdown";
import { Input } from "../ui/Input";
import { SettingContainer } from "../ui/SettingContainer";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";

interface CorrectionDictionaryProps {
  descriptionMode?: "inline" | "tooltip";
  grouped?: boolean;
}

const containsHangul = (text: string): boolean => /[\uAC00-\uD7A3]/.test(text);

const inferDefaultMatchMode = (wrong: string): MatchMode =>
  containsHangul(wrong) && [...wrong.trim()].length >= 3
    ? "jamo_fuzzy"
    : "exact";

export const CorrectionDictionary: React.FC<CorrectionDictionaryProps> =
  React.memo(({ descriptionMode = "tooltip", grouped = false }) => {
    const { t } = useTranslation();
    const [entries, setEntries] = useState<CorrectionEntry[]>([]);
    const [candidates, setCandidates] = useState<ReviewCandidate[]>([]);
    const [syncStatus, setSyncStatus] = useState<DictionarySyncStatus>({
      server_connected: false,
      server_url: null,
    });
    const [syncing, setSyncing] = useState(false);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);

    // Inline candidate draft edits before approval
    const [candDrafts, setCandDrafts] = useState<
      Record<string, { wrong: string; correct: string; mode: MatchMode }>
    >({});

    // Add form state
    const [wrong, setWrong] = useState("");
    const [correct, setCorrect] = useState("");
    const [notes, setNotes] = useState("");
    const [matchMode, setMatchMode] = useState<MatchMode>("exact");
    const [modeTouched, setModeTouched] = useState(false);

    // Filter & inline edit state
    const [searchQuery, setSearchQuery] = useState("");
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editWrong, setEditWrong] = useState("");
    const [editCorrect, setEditCorrect] = useState("");
    const [editNotes, setEditNotes] = useState("");
    const [editMode, setEditMode] = useState<MatchMode>("exact");

    // Import panel state
    const [showImport, setShowImport] = useState(false);
    const [importText, setImportText] = useState("");

    // Calibration Lab state (manual spoken vs. expected training & rule tester)
    const [showCalibration, setShowCalibration] = useState(false);
    const [calSpoken, setCalSpoken] = useState("");
    const [calExpected, setCalExpected] = useState("");
    const [calPreview, setCalPreview] =
      useState<DictionaryPreviewResult | null>(null);
    const [calCandidates, setCalCandidates] = useState<CorrectionCandidate[]>(
      [],
    );
    const [calDrafts, setCalDrafts] = useState<
      Record<number, { wrong: string; correct: string; mode: MatchMode }>
    >({});
    const [calAddedIndices, setCalAddedIndices] = useState<Set<number>>(
      () => new Set(),
    );
    const [calLoadingLast, setCalLoadingLast] = useState(false);

    const modeOptions: DropdownOption[] = useMemo(
      () => [
        {
          value: "jamo_fuzzy",
          label: t("settings.advanced.correctionDictionary.modes.jamoFuzzy"),
        },
        {
          value: "exact",
          label: t("settings.advanced.correctionDictionary.modes.exact"),
        },
        {
          value: "regex",
          label: t("settings.advanced.correctionDictionary.modes.regex"),
        },
      ],
      [t],
    );

    const modeLabel = useCallback(
      (mode: MatchMode) => {
        switch (mode) {
          case "jamo_fuzzy":
            return t("settings.advanced.correctionDictionary.modes.jamoFuzzy");
          case "exact":
            return t("settings.advanced.correctionDictionary.modes.exact");
          case "regex":
            return t("settings.advanced.correctionDictionary.modes.regex");
        }
      },
      [t],
    );

    const loadAll = useCallback(async () => {
      try {
        const [statusRes, entriesRes, candsRes] = await Promise.all([
          commands.getDictionarySyncStatus(),
          commands.getDictionaryEntries(),
          commands.getReviewCandidates("pending"),
        ]);
        setSyncStatus(statusRes);
        if (entriesRes.status === "ok") {
          setEntries(entriesRes.data);
        } else {
          notify({ title: entriesRes.error });
        }
        if (candsRes.status === "ok") {
          setCandidates(candsRes.data);
        }
      } catch (err) {
        console.error("Failed to load dictionary entries:", err);
      } finally {
        setLoading(false);
      }
    }, []);

    useEffect(() => {
      void loadAll();
      const unlistenDict = events.dictionaryUpdatePayload.listen((event) => {
        if (event.payload.action === "changed") {
          setEntries(event.payload.entries);
        }
      });
      const unlistenQueue = events.reviewQueueUpdatePayload.listen((event) => {
        if (event.payload.action === "changed") {
          setCandidates(event.payload.candidates);
        }
      });
      return () => {
        unlistenDict.then((unlisten) => unlisten());
        unlistenQueue.then((unlisten) => unlisten());
      };
    }, [loadAll]);

    const handleSyncServer = async () => {
      if (syncing) return;
      setSyncing(true);
      try {
        const [dictRes, candsRes] = await Promise.all([
          commands.syncDictionaryWithServer(),
          commands.getReviewCandidates("pending"),
        ]);
        if (dictRes.status === "ok") {
          setEntries(dictRes.data);
          notify({
            title: t("settings.advanced.correctionDictionary.serverSynced"),
          });
        } else {
          notify({ title: dictRes.error });
        }
        if (candsRes.status === "ok") {
          setCandidates(candsRes.data);
        }
      } finally {
        setSyncing(false);
      }
    };

    const getCandidateDraft = (cand: ReviewCandidate) =>
      candDrafts[cand.id] ?? {
        wrong: cand.wrong,
        correct: cand.correct,
        mode: cand.suggested_mode,
      };

    const updateCandidateDraft = (
      cand: ReviewCandidate,
      patch: Partial<{ wrong: string; correct: string; mode: MatchMode }>,
    ) => {
      const current = getCandidateDraft(cand);
      setCandDrafts((prev) => ({
        ...prev,
        [cand.id]: { ...current, ...patch },
      }));
    };

    const handleResolveCandidate = async (
      cand: ReviewCandidate,
      action: "approve" | "ignore",
    ) => {
      if (busy) return;
      setBusy(true);
      try {
        const draft = getCandidateDraft(cand);
        const res = await commands.resolveReviewCandidate(
          cand.id,
          action,
          action === "approve" ? draft.wrong.trim() : null,
          action === "approve" ? draft.correct.trim() : null,
          action === "approve" ? draft.mode : null,
          null,
        );
        if (res.status === "ok") {
          setCandidates((prev) => prev.filter((item) => item.id !== cand.id));
          setCandDrafts((prev) => {
            const next = { ...prev };
            delete next[cand.id];
            return next;
          });
          if (action === "approve" && res.data.entry) {
            const approvedEntry = res.data.entry;
            setEntries((prev) => [
              approvedEntry,
              ...prev.filter((e) => e.id !== approvedEntry.id),
            ]);
            notify({
              title: t(
                "settings.advanced.correctionDictionary.review.approvedToast",
                {
                  wrong: approvedEntry.wrong,
                  correct: approvedEntry.correct,
                },
              ),
            });
          }
        } else {
          notify({ title: res.error });
        }
      } finally {
        setBusy(false);
      }
    };

    const confidenceLabel = (c: CandidateConfidence) => {
      switch (c) {
        case "high":
          return t(
            "settings.advanced.correctionDictionary.review.confidenceHigh",
          );
        case "low":
          return t(
            "settings.advanced.correctionDictionary.review.confidenceLow",
          );
        default:
          return t(
            "settings.advanced.correctionDictionary.review.confidenceMedium",
          );
      }
    };

    const categoryLabel = (cat: CandidateCategory) => {
      switch (cat) {
        case "proper_noun":
          return t(
            "settings.advanced.correctionDictionary.review.categoryProperNoun",
          );
        case "spacing_grammar":
          return t(
            "settings.advanced.correctionDictionary.review.categoryGrammar",
          );
        default:
          return t(
            "settings.advanced.correctionDictionary.review.categoryTypo",
          );
      }
    };

    const handleWrongChange = (value: string) => {
      setWrong(value);
      if (!modeTouched) {
        setMatchMode(inferDefaultMatchMode(value));
      }
    };

    const handleAdd = async () => {
      const w = wrong.trim();
      const c = correct.trim();
      if (!w || !c || busy) return;

      setBusy(true);
      try {
        const res = await commands.addDictionaryEntry({
          wrong: w,
          correct: c,
          match_mode: matchMode,
          case_sensitive: false,
          enabled: true,
          source: "manual",
          notes: notes.trim() || null,
        });
        if (res.status === "ok") {
          const addedEntry = res.data;
          setEntries((prev) => [
            addedEntry,
            ...prev.filter((e) => e.id !== addedEntry.id),
          ]);
          setWrong("");
          setCorrect("");
          setNotes("");
          setMatchMode("exact");
          setModeTouched(false);
        } else {
          notify({ title: res.error });
        }
      } finally {
        setBusy(false);
      }
    };

    const handleKeyDownAdd = (e: React.KeyboardEvent) => {
      if (isComposingKeyEvent(e.nativeEvent)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        void handleAdd();
      }
    };

    const handleToggleEnabled = async (entry: CorrectionEntry) => {
      const res = await commands.updateDictionaryEntry({
        id: entry.id,
        wrong: null,
        correct: null,
        match_mode: null,
        case_sensitive: null,
        enabled: !entry.enabled,
        notes: null,
      });
      if (res.status === "ok") {
        const updated = res.data;
        setEntries((prev) =>
          prev.map((e) => (e.id === updated.id ? updated : e)),
        );
      } else {
        notify({ title: res.error });
      }
    };

    const startEdit = (entry: CorrectionEntry) => {
      setEditingId(entry.id);
      setEditWrong(entry.wrong);
      setEditCorrect(entry.correct);
      setEditNotes(entry.notes ?? "");
      setEditMode(entry.match_mode);
    };

    const cancelEdit = () => {
      setEditingId(null);
      setEditWrong("");
      setEditCorrect("");
      setEditNotes("");
    };

    const saveEdit = async () => {
      if (!editingId || busy) return;
      const w = editWrong.trim();
      const c = editCorrect.trim();
      if (!w || !c) return;

      setBusy(true);
      try {
        const res = await commands.updateDictionaryEntry({
          id: editingId,
          wrong: w,
          correct: c,
          match_mode: editMode,
          case_sensitive: null,
          enabled: null,
          notes: editNotes.trim(),
        });
        if (res.status === "ok") {
          const updated = res.data;
          setEntries((prev) =>
            prev.map((e) => (e.id === updated.id ? updated : e)),
          );
          cancelEdit();
        } else {
          notify({ title: res.error });
        }
      } finally {
        setBusy(false);
      }
    };

    const handleDelete = async (id: string) => {
      const res = await commands.deleteDictionaryEntry(id);
      if (res.status === "ok") {
        setEntries((prev) => prev.filter((e) => e.id !== id));
      } else {
        notify({ title: res.error });
      }
    };

    const handleOpenFile = async () => {
      const res = await commands.openDictionaryFile();
      if (res.status === "error") {
        notify({ title: res.error });
      }
    };

    const handleExportCopy = async () => {
      const res = await commands.exportDictionaryJson();
      if (res.status === "error") {
        notify({ title: res.error });
        return;
      }
      try {
        await navigator.clipboard.writeText(res.data);
        notify({
          title: t("settings.advanced.correctionDictionary.exportCopied"),
        });
      } catch {
        notify({
          title: t("settings.advanced.correctionDictionary.exportFailed"),
        });
      }
    };

    const handleImport = async () => {
      if (!importText.trim() || busy) return;
      setBusy(true);
      try {
        const res = await commands.importDictionaryJson(importText);
        if (res.status === "ok") {
          setEntries(res.data.entries);
          notify({
            title: t("settings.advanced.correctionDictionary.importSuccess", {
              added: res.data.added,
              updated: res.data.updated,
            }),
          });
          setImportText("");
          setShowImport(false);
        } else {
          notify({ title: res.error });
        }
      } finally {
        setBusy(false);
      }
    };

    useEffect(() => {
      if (!showCalibration || !calSpoken.trim()) {
        setCalPreview(null);
        return;
      }
      let cancelled = false;
      const timer = setTimeout(() => {
        void commands
          .previewDictionaryCorrection(calSpoken)
          .then((res) => {
            if (!cancelled) setCalPreview(res);
          })
          .catch(console.error);
      }, 150);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [showCalibration, calSpoken, entries]);

    const handleLoadLastRaw = async () => {
      if (calLoadingLast) return;
      setCalLoadingLast(true);
      try {
        const cap = await commands.getLastSttCapture();
        if (!cap) {
          notify({
            title: t(
              "settings.advanced.correctionDictionary.calibration.noLastRaw",
            ),
          });
          return;
        }
        const preview = await commands
          .previewDictionaryCorrection(cap.raw_stt_text)
          .catch(() => null);
        const appliedText = preview ? preview.output : cap.corrected_text;
        setCalSpoken(cap.raw_stt_text);
        setCalExpected(appliedText);
        if (preview) {
          setCalPreview(preview);
        }
        setCalCandidates([]);
        setCalDrafts({});
        setCalAddedIndices(new Set());
      } finally {
        setCalLoadingLast(false);
      }
    };

    const handleExtractCalibration = async () => {
      const s = calSpoken.trim();
      const e = calExpected.trim();
      if (!s || !e) return;
      const cands = await commands.extractCalibrationCandidates(s, e);
      setCalCandidates(cands);
      const nextDrafts: Record<
        number,
        { wrong: string; correct: string; mode: MatchMode }
      > = {};
      cands.forEach((c, idx) => {
        nextDrafts[idx] = {
          wrong: c.wrong,
          correct: c.correct,
          mode: c.suggested_mode,
        };
      });
      setCalDrafts(nextDrafts);
      setCalAddedIndices(new Set());
      if (cands.length === 0) {
        notify({
          title: t(
            "settings.advanced.correctionDictionary.calibration.noDiffFound",
          ),
        });
      }
    };

    const handleAddCalCandidate = async (idx: number) => {
      const draft = calDrafts[idx];
      if (!draft || busy) return;
      const w = draft.wrong.trim();
      const c = draft.correct.trim();
      if (!w || !c || w === c) return;
      setBusy(true);
      try {
        const res = await commands.addDictionaryEntry({
          wrong: w,
          correct: c,
          match_mode: draft.mode,
          case_sensitive: false,
          enabled: true,
          source: "manual",
          notes: "교정 학습 랩 수동 비교",
        });
        if (res.status === "ok") {
          const addedEntry = res.data;
          setEntries((prev) => [
            addedEntry,
            ...prev.filter((e) => e.id !== addedEntry.id),
          ]);
          setCalAddedIndices((prev) => new Set(prev).add(idx));
        } else {
          notify({ title: res.error });
        }
      } finally {
        setBusy(false);
      }
    };

    const filteredEntries = useMemo(() => {
      const q = searchQuery.trim().toLowerCase();
      if (!q) return entries;
      return entries.filter(
        (e) =>
          e.wrong.toLowerCase().includes(q) ||
          e.correct.toLowerCase().includes(q) ||
          (e.notes?.toLowerCase().includes(q) ?? false),
      );
    }, [entries, searchQuery]);

    return (
      <SettingContainer
        title={t("settings.advanced.correctionDictionary.title")}
        description={t("settings.advanced.correctionDictionary.description")}
        descriptionMode={descriptionMode}
        grouped={grouped}
        layout="stacked"
      >
        <div className="space-y-3">
          {/* Server vs Local management banner */}
          <div className="rounded-lg border border-line bg-wash/50 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Badge
                variant={syncStatus.server_connected ? "primary" : "secondary"}
              >
                {syncStatus.server_connected
                  ? t("settings.advanced.correctionDictionary.modeServer")
                  : t("settings.advanced.correctionDictionary.modeLocal")}
              </Badge>
              <span className="text-xs text-ink-3 truncate">
                {syncStatus.server_connected && syncStatus.server_url
                  ? t(
                      "settings.advanced.correctionDictionary.serverManagedHint",
                      { url: syncStatus.server_url },
                    )
                  : t(
                      "settings.advanced.correctionDictionary.localManagedHint",
                    )}
              </span>
            </div>
            {syncStatus.server_connected && (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleSyncServer}
                  disabled={syncing}
                  className="inline-flex items-center gap-1"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${syncing ? "animate-spin" : ""}`}
                  />
                  <span>
                    {t("settings.advanced.correctionDictionary.syncNow")}
                  </span>
                </Button>
                {syncStatus.server_url && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      if (syncStatus.server_url) {
                        void openUrl(syncStatus.server_url).catch(
                          console.error,
                        );
                      }
                    }}
                    className="inline-flex items-center gap-1"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>
                      {t(
                        "settings.advanced.correctionDictionary.openDashboard",
                      )}
                    </span>
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Pending AI Review Queue */}
          {candidates.length > 0 && (
            <div className="rounded-lg border border-logo-primary/30 bg-logo-primary/5 p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
                  <Sparkles className="w-3.5 h-3.5 text-logo-primary" />
                  <span>
                    {t("settings.advanced.correctionDictionary.review.title", {
                      count: candidates.length,
                    })}
                  </span>
                </div>
                <span className="text-xs text-ink-3">
                  {t("settings.advanced.correctionDictionary.review.subtitle")}
                </span>
              </div>

              <div className="space-y-2 max-h-72 overflow-y-auto">
                {candidates.map((cand) => {
                  const draft = getCandidateDraft(cand);
                  return (
                    <div
                      key={cand.id}
                      className="rounded-md border border-line bg-background p-2.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={
                              cand.confidence === "high"
                                ? "primary"
                                : "secondary"
                            }
                            className="px-1.5 py-0.5 text-[11px]"
                          >
                            {confidenceLabel(cand.confidence)}
                          </Badge>
                          <Badge
                            variant="secondary"
                            className="px-1.5 py-0.5 text-[11px]"
                          >
                            {categoryLabel(cand.category)}
                          </Badge>
                          {cand.occurrence_count > 1 && (
                            <Badge
                              variant="secondary"
                              className="px-1.5 py-0.5 text-[11px]"
                            >
                              {t(
                                "settings.advanced.correctionDictionary.review.occurrences",
                                { count: cand.occurrence_count },
                              )}
                            </Badge>
                          )}
                        </div>
                        {cand.reason && (
                          <span className="text-xs text-ink-3 truncate max-w-xs">
                            {cand.reason}
                          </span>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
                        <div className="sm:col-span-4">
                          <Input
                            type="text"
                            value={draft.wrong}
                            onChange={(e) =>
                              updateCandidateDraft(cand, {
                                wrong: e.target.value,
                              })
                            }
                            variant="compact"
                            className="w-full"
                            disabled={busy}
                          />
                        </div>
                        <div className="sm:col-span-4">
                          <Input
                            type="text"
                            value={draft.correct}
                            onChange={(e) =>
                              updateCandidateDraft(cand, {
                                correct: e.target.value,
                              })
                            }
                            variant="compact"
                            className="w-full"
                            disabled={busy}
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <Dropdown
                            options={modeOptions}
                            selectedValue={draft.mode}
                            onSelect={(val) =>
                              updateCandidateDraft(cand, {
                                mode: val as MatchMode,
                              })
                            }
                            tone="neutral"
                            disabled={busy}
                            className="w-full"
                          />
                        </div>
                        <div className="sm:col-span-2 flex items-center justify-end gap-1">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() =>
                              void handleResolveCandidate(cand, "approve")
                            }
                            disabled={
                              !draft.wrong.trim() ||
                              !draft.correct.trim() ||
                              busy
                            }
                            title={t(
                              "settings.advanced.correctionDictionary.review.approve",
                            )}
                          >
                            <Check className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void handleResolveCandidate(cand, "ignore")
                            }
                            disabled={busy}
                            title={t(
                              "settings.advanced.correctionDictionary.review.ignore",
                            )}
                          >
                            <X className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </div>

                      {cand.sample_before && (
                        <p className="text-[11px] text-ink-3 line-clamp-2">
                          {cand.sample_before}
                          {cand.sample_after &&
                          cand.sample_after !== cand.sample_before
                            ? ` → ${cand.sample_after}`
                            : ""}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-ink-3">
              {t("settings.advanced.correctionDictionary.count", {
                count: entries.length,
              })}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant={showCalibration ? "primary" : "secondary"}
                size="sm"
                onClick={() => setShowCalibration((prev) => !prev)}
                className="inline-flex items-center gap-1.5"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                <span>
                  {t(
                    "settings.advanced.correctionDictionary.calibration.toggle",
                  )}
                </span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleOpenFile}
                className="inline-flex items-center gap-1.5"
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>
                  {t("settings.advanced.correctionDictionary.openFile")}
                </span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleExportCopy}
                disabled={entries.length === 0}
                className="inline-flex items-center gap-1.5"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>
                  {t("settings.advanced.correctionDictionary.export")}
                </span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowImport((prev) => !prev)}
                className="inline-flex items-center gap-1.5"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>
                  {t("settings.advanced.correctionDictionary.import")}
                </span>
              </Button>
            </div>
          </div>

          {/* Import JSON drawer */}
          {showImport && (
            <div className="p-3 rounded-lg border border-line bg-wash/50 space-y-2">
              <Textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={t(
                  "settings.advanced.correctionDictionary.importPlaceholder",
                )}
                rows={4}
                className="w-full font-mono text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setShowImport(false);
                    setImportText("");
                  }}
                >
                  {t("settings.advanced.correctionDictionary.cancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={handleImport}
                  disabled={!importText.trim() || busy}
                >
                  {t("settings.advanced.correctionDictionary.importConfirm")}
                </Button>
              </div>
            </div>
          )}

          {/* Calibration Lab & Rule Tester drawer */}
          {showCalibration && (
            <div className="p-3.5 rounded-lg border border-logo-primary/30 bg-logo-primary/5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
                    <FlaskConical className="w-3.5 h-3.5 text-logo-primary" />
                    <span>
                      {t(
                        "settings.advanced.correctionDictionary.calibration.title",
                      )}
                    </span>
                  </div>
                  <p className="text-xs text-ink-3">
                    {t(
                      "settings.advanced.correctionDictionary.calibration.subtitle",
                    )}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleLoadLastRaw()}
                  disabled={calLoadingLast}
                  className="inline-flex items-center gap-1 shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>
                    {t(
                      "settings.advanced.correctionDictionary.calibration.loadLastRaw",
                    )}
                  </span>
                </Button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-ink-2">
                    {t(
                      "settings.advanced.correctionDictionary.calibration.spokenLabel",
                    )}
                  </label>
                  <Textarea
                    value={calSpoken}
                    onChange={(e) => setCalSpoken(e.target.value)}
                    placeholder={t(
                      "settings.advanced.correctionDictionary.calibration.spokenPlaceholder",
                    )}
                    rows={3}
                    className="w-full text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-ink-2">
                    {t(
                      "settings.advanced.correctionDictionary.calibration.expectedLabel",
                    )}
                  </label>
                  <Textarea
                    value={calExpected}
                    onChange={(e) => setCalExpected(e.target.value)}
                    placeholder={t(
                      "settings.advanced.correctionDictionary.calibration.expectedPlaceholder",
                    )}
                    rows={3}
                    className="w-full text-xs"
                  />
                </div>
              </div>

              {calPreview && (
                <div className="rounded-md border border-line bg-background p-2.5 space-y-1.5">
                  <div className="text-xs font-medium text-ink-2">
                    {t(
                      "settings.advanced.correctionDictionary.calibration.previewTitle",
                    )}
                  </div>
                  <p className="text-xs text-text whitespace-pre-wrap break-words">
                    {calPreview.output}
                  </p>
                  {calPreview.applied_rules.length === 0 ? (
                    <p className="text-[11px] text-ink-3">
                      {t(
                        "settings.advanced.correctionDictionary.calibration.noRulesMatched",
                      )}
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {calPreview.applied_rules.map((trace) => (
                        <Badge
                          key={trace.rule_id}
                          variant="secondary"
                          className="text-[11px] px-1.5 py-0.5"
                        >
                          {t(
                            "settings.advanced.correctionDictionary.calibration.matchedRule",
                            {
                              wrong: trace.wrong,
                              correct: trace.correct,
                              count: trace.hits,
                            },
                          )}{" "}
                          · {modeLabel(trace.match_mode)}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex justify-end">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleExtractCalibration()}
                  disabled={!calSpoken.trim() || !calExpected.trim()}
                >
                  {t(
                    "settings.advanced.correctionDictionary.calibration.extractBtn",
                  )}
                </Button>
              </div>

              {calCandidates.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-ink-2">
                    {t(
                      "settings.advanced.correctionDictionary.calibration.candidatesTitle",
                      { count: calCandidates.length },
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {calCandidates.map((cand, idx) => {
                      const draft = calDrafts[idx] ?? {
                        wrong: cand.wrong,
                        correct: cand.correct,
                        mode: cand.suggested_mode,
                      };
                      const isAdded =
                        cand.already_in_dictionary || calAddedIndices.has(idx);
                      return (
                        <div
                          key={`${cand.wrong}-${cand.correct}-${idx}`}
                          className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center rounded-md border border-line bg-background p-2"
                        >
                          <div className="sm:col-span-4">
                            <Input
                              type="text"
                              value={draft.wrong}
                              onChange={(e) =>
                                setCalDrafts((prev) => ({
                                  ...prev,
                                  [idx]: { ...draft, wrong: e.target.value },
                                }))
                              }
                              variant="compact"
                              className="w-full"
                              disabled={busy || isAdded}
                            />
                          </div>
                          <div className="sm:col-span-4">
                            <Input
                              type="text"
                              value={draft.correct}
                              onChange={(e) =>
                                setCalDrafts((prev) => ({
                                  ...prev,
                                  [idx]: { ...draft, correct: e.target.value },
                                }))
                              }
                              variant="compact"
                              className="w-full"
                              disabled={busy || isAdded}
                            />
                          </div>
                          <div className="sm:col-span-2">
                            <Dropdown
                              options={modeOptions}
                              selectedValue={draft.mode}
                              onSelect={(val) =>
                                setCalDrafts((prev) => ({
                                  ...prev,
                                  [idx]: { ...draft, mode: val as MatchMode },
                                }))
                              }
                              tone="neutral"
                              disabled={busy || isAdded}
                              className="w-full"
                            />
                          </div>
                          <div className="sm:col-span-2 flex justify-end">
                            <Button
                              variant={isAdded ? "secondary" : "primary"}
                              size="sm"
                              onClick={() => void handleAddCalCandidate(idx)}
                              disabled={
                                isAdded ||
                                busy ||
                                !draft.wrong.trim() ||
                                !draft.correct.trim() ||
                                draft.wrong.trim() === draft.correct.trim()
                              }
                              className="w-full"
                            >
                              {isAdded
                                ? t(
                                    "settings.advanced.correctionDictionary.calibration.addedToDictionary",
                                  )
                                : t(
                                    "settings.advanced.correctionDictionary.calibration.addToDictionary",
                                  )}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Add new rule row */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
            <div className="sm:col-span-4">
              <Input
                type="text"
                value={wrong}
                onChange={(e) => handleWrongChange(e.target.value)}
                onKeyDown={handleKeyDownAdd}
                placeholder={t(
                  "settings.advanced.correctionDictionary.wrongPlaceholder",
                )}
                variant="compact"
                className="w-full"
                disabled={busy}
              />
            </div>
            <div className="sm:col-span-4">
              <Input
                type="text"
                value={correct}
                onChange={(e) => setCorrect(e.target.value)}
                onKeyDown={handleKeyDownAdd}
                placeholder={t(
                  "settings.advanced.correctionDictionary.correctPlaceholder",
                )}
                variant="compact"
                className="w-full"
                disabled={busy}
              />
            </div>
            <div className="sm:col-span-2">
              <Dropdown
                options={modeOptions}
                selectedValue={matchMode}
                onSelect={(val) => {
                  setMatchMode(val as MatchMode);
                  setModeTouched(true);
                }}
                disabled={busy}
                tone="neutral"
                className="w-full"
              />
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <Button
                variant="primary"
                size="md"
                onClick={handleAdd}
                disabled={
                  !wrong.trim() ||
                  !correct.trim() ||
                  wrong.trim() === correct.trim() ||
                  busy
                }
                className="w-full inline-flex items-center justify-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t("settings.advanced.correctionDictionary.add")}</span>
              </Button>
            </div>
          </div>

          {matchMode === "jamo_fuzzy" &&
            containsHangul(wrong) &&
            [...wrong.trim()].length > 0 &&
            [...wrong.trim()].length < 3 && (
              <p className="text-[11px] text-ink-3">
                {t("settings.advanced.correctionDictionary.shortFuzzyHint")}
              </p>
            )}

          <Input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onKeyDown={handleKeyDownAdd}
            placeholder={t(
              "settings.advanced.correctionDictionary.notesPlaceholder",
            )}
            variant="compact"
            className="w-full text-xs"
            disabled={busy}
          />

          {/* Search box */}
          {entries.length > 5 && (
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t(
                "settings.advanced.correctionDictionary.searchPlaceholder",
              )}
              variant="compact"
              className="w-full"
            />
          )}

          {/* Rules list */}
          {loading ? (
            <p className="text-xs text-ink-3 py-2">
              {t("settings.advanced.correctionDictionary.loading")}
            </p>
          ) : entries.length === 0 ? (
            <p className="text-xs text-ink-3 py-2">
              {t("settings.advanced.correctionDictionary.empty")}
            </p>
          ) : filteredEntries.length === 0 ? (
            <p className="text-xs text-ink-3 py-2">
              {t("settings.advanced.correctionDictionary.noMatches")}
            </p>
          ) : (
            <div className="rounded-lg border border-line divide-y divide-line max-h-72 overflow-y-auto">
              {filteredEntries.map((entry) => {
                const isEditing = editingId === entry.id;
                if (isEditing) {
                  return (
                    <div key={entry.id} className="p-2.5 space-y-2 bg-wash/40">
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                        <div className="sm:col-span-4">
                          <Input
                            type="text"
                            value={editWrong}
                            onChange={(e) => setEditWrong(e.target.value)}
                            variant="compact"
                            className="w-full"
                          />
                        </div>
                        <div className="sm:col-span-4">
                          <Input
                            type="text"
                            value={editCorrect}
                            onChange={(e) => setEditCorrect(e.target.value)}
                            variant="compact"
                            className="w-full"
                          />
                        </div>
                        <div className="sm:col-span-4">
                          <Dropdown
                            options={modeOptions}
                            selectedValue={editMode}
                            onSelect={(val) => setEditMode(val as MatchMode)}
                            tone="neutral"
                            className="w-full"
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Input
                          type="text"
                          value={editNotes}
                          onChange={(e) => setEditNotes(e.target.value)}
                          placeholder={t(
                            "settings.advanced.correctionDictionary.notesPlaceholder",
                          )}
                          variant="compact"
                          className="flex-1 text-xs"
                        />
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={saveEdit}
                          disabled={
                            !editWrong.trim() || !editCorrect.trim() || busy
                          }
                          aria-label={t(
                            "settings.advanced.correctionDictionary.save",
                          )}
                        >
                          <Check className="w-3.5 h-3.5" />
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={cancelEdit}
                          aria-label={t(
                            "settings.advanced.correctionDictionary.cancel",
                          )}
                        >
                          <X className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={entry.id}
                    className={`px-3 py-2 flex items-center justify-between gap-3 ${
                      entry.enabled ? "" : "opacity-60"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <Switch
                        checked={entry.enabled}
                        onChange={() => void handleToggleEnabled(entry)}
                        ariaLabel={t(
                          "settings.advanced.correctionDictionary.toggle",
                          { wrong: entry.wrong },
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-sm">
                          <span className="font-medium break-all text-ink-2">
                            {entry.wrong}
                          </span>
                          <span className="text-ink-3">→</span>
                          <span className="font-semibold break-all text-text">
                            {entry.correct}
                          </span>
                        </div>
                        {entry.notes && (
                          <p className="text-xs text-ink-3 truncate">
                            {entry.notes}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Badge variant="secondary" className="px-2 py-0.5">
                        {modeLabel(entry.match_mode)}
                      </Badge>
                      {entry.hit_count > 0 && (
                        <Badge variant="secondary" className="px-2 py-0.5">
                          {t("settings.advanced.correctionDictionary.hits", {
                            count: entry.hit_count,
                          })}
                        </Badge>
                      )}
                      <button
                        type="button"
                        onClick={() => startEdit(entry)}
                        className="p-1 text-ink-3 hover:text-text cursor-pointer"
                        title={t("settings.advanced.correctionDictionary.edit")}
                        aria-label={t(
                          "settings.advanced.correctionDictionary.edit",
                        )}
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(entry.id)}
                        className="p-1 text-ink-3 hover:text-red-500 cursor-pointer"
                        title={t(
                          "settings.advanced.correctionDictionary.delete",
                        )}
                        aria-label={t(
                          "settings.advanced.correctionDictionary.delete",
                        )}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SettingContainer>
    );
  });
CorrectionDictionary.displayName = "CorrectionDictionary";

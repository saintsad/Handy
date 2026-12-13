import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Copy,
  FileCode2,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  commands,
  events,
  type CorrectionEntry,
  type MatchMode,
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

const containsHangul = (text: string): boolean =>
  /[\uAC00-\uD7A3]/.test(text);

const inferDefaultMatchMode = (wrong: string): MatchMode =>
  containsHangul(wrong) && [...wrong.trim()].length >= 2
    ? "jamo_fuzzy"
    : "exact";

export const CorrectionDictionary: React.FC<CorrectionDictionaryProps> =
  React.memo(({ descriptionMode = "tooltip", grouped = false }) => {
    const { t } = useTranslation();
    const [entries, setEntries] = useState<CorrectionEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);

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

    const loadEntries = useCallback(async () => {
      try {
        const res = await commands.getDictionaryEntries();
        if (res.status === "ok") {
          setEntries(res.data);
        } else {
          notify({ title: res.error });
        }
      } catch (err) {
        console.error("Failed to load dictionary entries:", err);
      } finally {
        setLoading(false);
      }
    }, []);

    useEffect(() => {
      loadEntries();
      const unlistenPromise = events.dictionaryUpdatePayload.listen((event) => {
        if (event.payload.action === "changed") {
          setEntries(event.payload.entries);
        }
      });
      return () => {
        unlistenPromise.then((unlisten) => unlisten());
      };
    }, [loadEntries]);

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
      if (res.status === "error") {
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
      if (res.status === "error") {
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
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-ink-3">
              {t("settings.advanced.correctionDictionary.count", {
                count: entries.length,
              })}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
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
                disabled={!wrong.trim() || !correct.trim() || busy}
                className="w-full inline-flex items-center justify-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t("settings.advanced.correctionDictionary.add")}</span>
              </Button>
            </div>
          </div>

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
                    <div
                      key={entry.id}
                      className="p-2.5 space-y-2 bg-wash/40"
                    >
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

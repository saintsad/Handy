import React, { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { RefreshCcw } from "lucide-react";
import {
  commands,
  type PostProcessApiFormat,
  type PostProcessOutputTarget,
} from "@/bindings";
import { formatKeyCombination } from "@/lib/utils/keyboard";
import { useOsType } from "@/hooks/useOsType";
import { useShortcutCapture } from "@/hooks/useShortcutCapture";
import { usePressAway } from "@/hooks/usePressAway";
import { notify } from "@/stores/noticeStore";

import { Alert } from "../../ui/Alert";
import {
  Dropdown,
  SettingContainer,
  SettingsGroup,
  Textarea,
  ToggleSwitch,
} from "@/components/ui";
import { Button } from "../../ui/Button";
import { ResetButton } from "../../ui/ResetButton";
import { Input } from "../../ui/Input";

import { ProviderSelect } from "../PostProcessingSettingsApi/ProviderSelect";
import { BaseUrlField } from "../PostProcessingSettingsApi/BaseUrlField";
import { ApiKeyField } from "../PostProcessingSettingsApi/ApiKeyField";
import { ModelSelect } from "../PostProcessingSettingsApi/ModelSelect";
import { usePostProcessProviderState } from "../PostProcessingSettingsApi/usePostProcessProviderState";
import { useSettings } from "../../../hooks/useSettings";

const PostProcessingSettingsApiComponent: React.FC = () => {
  const { t } = useTranslation();
  const state = usePostProcessProviderState();

  return (
    <>
      <SettingContainer
        title={t("settings.postProcessing.api.provider.title")}
        description={t("settings.postProcessing.api.provider.description")}
        descriptionMode="tooltip"
        layout="horizontal"
        grouped={true}
      >
        <div className="flex items-center gap-2">
          <ProviderSelect
            options={state.providerOptions}
            value={state.selectedProviderId}
            onChange={state.handleProviderSelect}
          />
        </div>
      </SettingContainer>

      {state.isAppleProvider ? (
        state.appleIntelligenceUnavailable ? (
          <Alert variant="error" contained>
            {t("settings.postProcessing.api.appleIntelligence.unavailable")}
          </Alert>
        ) : null
      ) : (
        <>
          {state.isCustomProvider && (
            <SettingContainer
              title={t("settings.postProcessing.api.apiFormat.title")}
              description={t(
                "settings.postProcessing.api.apiFormat.description",
              )}
              descriptionMode="tooltip"
              layout="horizontal"
              grouped={true}
            >
              <Dropdown
                options={[
                  {
                    value: "openai",
                    label: t(
                      "settings.postProcessing.api.apiFormat.options.openai",
                    ),
                  },
                  {
                    value: "anthropic",
                    label: t(
                      "settings.postProcessing.api.apiFormat.options.anthropic",
                    ),
                  },
                ]}
                selectedValue={state.apiFormat}
                onSelect={(value) =>
                  state.handleApiFormatChange(value as PostProcessApiFormat)
                }
                disabled={state.isApiFormatUpdating}
              />
            </SettingContainer>
          )}

          {state.selectedProvider?.id === "custom" && (
            <SettingContainer
              title={t("settings.postProcessing.api.baseUrl.title")}
              description={t("settings.postProcessing.api.baseUrl.description")}
              descriptionMode="tooltip"
              layout="horizontal"
              grouped={true}
            >
              <div className="flex items-center gap-2">
                <BaseUrlField
                  value={state.baseUrl}
                  onBlur={state.handleBaseUrlChange}
                  placeholder={
                    state.apiFormat === "anthropic"
                      ? t(
                          "settings.postProcessing.api.baseUrl.placeholderAnthropic",
                        )
                      : t("settings.postProcessing.api.baseUrl.placeholder")
                  }
                  disabled={state.isBaseUrlUpdating}
                  className="min-w-[380px]"
                />
              </div>
            </SettingContainer>
          )}

          <SettingContainer
            title={t("settings.postProcessing.api.apiKey.title")}
            description={t("settings.postProcessing.api.apiKey.description")}
            descriptionMode="tooltip"
            layout="horizontal"
            grouped={true}
          >
            <div className="flex items-center gap-2">
              <ApiKeyField
                value={state.apiKey}
                onBlur={state.handleApiKeyChange}
                placeholder={t(
                  "settings.postProcessing.api.apiKey.placeholder",
                )}
                disabled={state.isApiKeyUpdating}
                className="min-w-[320px]"
              />
            </div>
          </SettingContainer>
        </>
      )}

      {!state.isAppleProvider && (
        <SettingContainer
          title={t("settings.postProcessing.api.model.title")}
          description={
            state.isCustomProvider
              ? t("settings.postProcessing.api.model.descriptionCustom")
              : t("settings.postProcessing.api.model.descriptionDefault")
          }
          descriptionMode="tooltip"
          layout="stacked"
          grouped={true}
        >
          <div className="flex items-center gap-2">
            <ModelSelect
              value={state.model}
              options={state.modelOptions}
              disabled={state.isModelUpdating}
              isLoading={state.isFetchingModels}
              placeholder={
                state.modelOptions.length > 0
                  ? t(
                      "settings.postProcessing.api.model.placeholderWithOptions",
                    )
                  : t("settings.postProcessing.api.model.placeholderNoOptions")
              }
              onSelect={state.handleModelSelect}
              onCreate={state.handleModelCreate}
              onBlur={() => {}}
              className="flex-1 min-w-[380px]"
            />
            <ResetButton
              onClick={state.handleRefreshModels}
              disabled={state.isFetchingModels}
              ariaLabel={t("settings.postProcessing.api.model.refreshModels")}
              className="flex h-10 w-10 items-center justify-center"
            >
              <RefreshCcw
                className={`h-4 w-4 ${state.isFetchingModels ? "animate-spin" : ""}`}
              />
            </ResetButton>
          </div>
        </SettingContainer>
      )}
    </>
  );
};

const DEFAULT_APPEND_TEMPLATE = "- {{YYYY-MM-DD HH:mm}} {{text}}";

const parseCommaList = (raw: string): string[] =>
  raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const joinCommaList = (items?: string[]): string => (items || []).join(", ");

interface PromptEditorFieldsProps {
  draftName: string;
  setDraftName: (value: string) => void;
  draftText: string;
  setDraftText: (value: string) => void;
  draftTriggers: string;
  setDraftTriggers: (value: string) => void;
  draftUseLlm: boolean;
  setDraftUseLlm: (value: boolean) => void;
  draftOutputTarget: PostProcessOutputTarget;
  setDraftOutputTarget: (value: PostProcessOutputTarget) => void;
  draftFilePath: string;
  setDraftFilePath: (value: string) => void;
  draftLineTemplate: string;
  setDraftLineTemplate: (value: string) => void;
  draftAppUrl: string;
  setDraftAppUrl: (value: string) => void;
  onBrowseFile: () => void;
}

const PromptEditorFields: React.FC<PromptEditorFieldsProps> = ({
  draftName,
  setDraftName,
  draftText,
  setDraftText,
  draftTriggers,
  setDraftTriggers,
  draftUseLlm,
  setDraftUseLlm,
  draftOutputTarget,
  setDraftOutputTarget,
  draftFilePath,
  setDraftFilePath,
  draftLineTemplate,
  setDraftLineTemplate,
  draftAppUrl,
  setDraftAppUrl,
  onBrowseFile,
}) => {
  const { t } = useTranslation();

  return (
    <>
      <div className="space-y-2 flex flex-col">
        <label className="text-sm font-semibold">
          {t("settings.postProcessing.prompts.promptLabel")}
        </label>
        <Input
          type="text"
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          placeholder={t(
            "settings.postProcessing.prompts.promptLabelPlaceholder",
          )}
          variant="compact"
        />
      </div>

      <div className="space-y-1.5 flex flex-col">
        <label className="text-sm font-semibold">
          {t("settings.postProcessing.prompts.voiceTriggersLabel")}
        </label>
        <Input
          type="text"
          value={draftTriggers}
          onChange={(e) => setDraftTriggers(e.target.value)}
          placeholder={t(
            "settings.postProcessing.prompts.voiceTriggersPlaceholder",
          )}
          variant="compact"
        />
        <p className="text-xs text-ink-3">
          {t("settings.postProcessing.prompts.voiceTriggersHint")}
        </p>
      </div>

      <div className="pt-1">
        <ToggleSwitch
          checked={draftUseLlm}
          onChange={setDraftUseLlm}
          label={t("settings.postProcessing.prompts.useLlmLabel")}
          description={t("settings.postProcessing.prompts.useLlmHint")}
          descriptionMode="tooltip"
          grouped={false}
        />
      </div>

      {draftUseLlm && (
        <div className="space-y-2 flex flex-col">
          <label className="text-sm font-semibold">
            {t("settings.postProcessing.prompts.promptInstructions")}
          </label>
          <Textarea
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            placeholder={t(
              "settings.postProcessing.prompts.promptInstructionsPlaceholder",
            )}
          />
          <p className="text-xs text-ink-3">
            <Trans
              i18nKey="settings.postProcessing.prompts.promptTip"
              components={{ code: <code /> }}
            />
          </p>
        </div>
      )}

      <div className="space-y-2 flex flex-col">
        <label className="text-sm font-semibold">
          {t("settings.postProcessing.prompts.outputTargetLabel")}
        </label>
        <Dropdown
          selectedValue={draftOutputTarget}
          options={[
            {
              value: "paste",
              label: t("settings.postProcessing.prompts.outputTargetPaste"),
            },
            {
              value: "append_file",
              label: t(
                "settings.postProcessing.prompts.outputTargetAppendFile",
              ),
            },
            {
              value: "app_scheme",
              label: t("settings.postProcessing.prompts.outputTargetAppScheme"),
            },
          ]}
          onSelect={(value) =>
            setDraftOutputTarget(
              value === "append_file"
                ? "append_file"
                : value === "app_scheme"
                  ? "app_scheme"
                  : "paste",
            )
          }
        />
      </div>

      {draftOutputTarget === "append_file" && (
        <div className="space-y-3 rounded-md border border-line bg-wash/40 p-3">
          <div className="space-y-1.5 flex flex-col">
            <label className="text-sm font-semibold">
              {t("settings.postProcessing.prompts.outputFilePathLabel")}
            </label>
            <div className="flex gap-2">
              <Input
                type="text"
                value={draftFilePath}
                onChange={(e) => setDraftFilePath(e.target.value)}
                placeholder={t(
                  "settings.postProcessing.prompts.outputFilePathPlaceholder",
                )}
                variant="compact"
                className="flex-1"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onBrowseFile}
                className="shrink-0"
              >
                {t("settings.postProcessing.prompts.browseFile")}
              </Button>
            </div>
            <p className="text-xs text-ink-3">
              {t("settings.postProcessing.prompts.outputFilePathHint")}
            </p>
          </div>

          <div className="space-y-1.5 flex flex-col">
            <label className="text-sm font-semibold">
              {t("settings.postProcessing.prompts.appendTemplateLabel")}
            </label>
            <Input
              type="text"
              value={draftLineTemplate}
              onChange={(e) => setDraftLineTemplate(e.target.value)}
              placeholder={t(
                "settings.postProcessing.prompts.appendTemplatePlaceholder",
              )}
              variant="compact"
            />
            <p className="text-xs text-ink-3">
              {t("settings.postProcessing.prompts.appendTemplateHint")}
            </p>
          </div>
        </div>
      )}

      {draftOutputTarget === "app_scheme" && (
        <div className="space-y-2 rounded-md border border-line bg-wash/40 p-3">
          <label className="text-sm font-semibold">
            {t("settings.postProcessing.prompts.appUrlTemplateLabel")}
          </label>
          <Input
            type="text"
            value={draftAppUrl}
            onChange={(e) => setDraftAppUrl(e.target.value)}
            placeholder={t(
              "settings.postProcessing.prompts.appUrlTemplatePlaceholder",
            )}
            variant="compact"
          />
          <p className="text-xs text-ink-3">
            {t("settings.postProcessing.prompts.appUrlTemplateHint")}
          </p>
        </div>
      )}
    </>
  );
};

const PostProcessingSettingsPromptsComponent: React.FC = () => {
  const { t } = useTranslation();
  const { getSetting, updateSetting, isUpdating, refreshSettings } =
    useSettings();
  const [isCreating, setIsCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftText, setDraftText] = useState("");
  const [draftTriggers, setDraftTriggers] = useState("");
  const [draftUseLlm, setDraftUseLlm] = useState(true);
  const [draftOutputTarget, setDraftOutputTarget] =
    useState<PostProcessOutputTarget>("paste");
  const [draftFilePath, setDraftFilePath] = useState("");
  const [draftLineTemplate, setDraftLineTemplate] = useState(
    DEFAULT_APPEND_TEMPLATE,
  );
  const [draftAppUrl, setDraftAppUrl] = useState("");

  const prompts = getSetting("post_process_prompts") || [];
  const selectedPromptId = getSetting("post_process_selected_prompt_id") || "";
  const selectedPrompt =
    prompts.find((prompt) => prompt.id === selectedPromptId) || null;

  const syncDraftFromSelected = (prompt: typeof selectedPrompt) => {
    if (prompt) {
      setDraftName(prompt.name);
      setDraftText(prompt.prompt);
      setDraftTriggers(joinCommaList(prompt.voice_triggers));
      setDraftUseLlm(prompt.use_llm ?? true);
      setDraftOutputTarget(prompt.output_target ?? "paste");
      setDraftFilePath(prompt.output_file_path ?? "");
      setDraftLineTemplate(
        prompt.append_line_template || DEFAULT_APPEND_TEMPLATE,
      );
      setDraftAppUrl(prompt.app_url_template ?? "");
    } else {
      setDraftName("");
      setDraftText("");
      setDraftTriggers("");
      setDraftUseLlm(true);
      setDraftOutputTarget("paste");
      setDraftFilePath("");
      setDraftLineTemplate(DEFAULT_APPEND_TEMPLATE);
      setDraftAppUrl("");
    }
  };

  useEffect(() => {
    if (isCreating) return;
    syncDraftFromSelected(selectedPrompt);
  }, [
    isCreating,
    selectedPromptId,
    selectedPrompt?.name,
    selectedPrompt?.prompt,
    selectedPrompt?.use_llm,
    selectedPrompt?.output_target,
    selectedPrompt?.output_file_path,
    selectedPrompt?.append_line_template,
    selectedPrompt?.app_url_template,
    joinCommaList(selectedPrompt?.voice_triggers),
  ]);

  const handleBrowseOutputFile = async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [
          {
            name: "Markdown / Text",
            extensions: ["md", "txt"],
          },
        ],
      });
      if (typeof selected === "string" && selected.trim()) {
        setDraftFilePath(selected);
      }
    } catch (error) {
      console.error("Failed to pick output file:", error);
    }
  };

  const handlePromptSelect = (promptId: string | null) => {
    if (!promptId) return;
    updateSetting("post_process_selected_prompt_id", promptId);
    setIsCreating(false);
  };

  const isDraftValid =
    draftName.trim().length > 0 &&
    (!draftUseLlm || draftText.trim().length > 0) &&
    (draftOutputTarget !== "append_file" || draftFilePath.trim().length > 0) &&
    (draftOutputTarget !== "app_scheme" || draftAppUrl.trim().length > 0);

  const handleCreatePrompt = async () => {
    if (!isDraftValid) return;

    try {
      const result = await commands.addPostProcessPrompt(
        draftName.trim(),
        draftText.trim(),
        parseCommaList(draftTriggers),
        draftUseLlm,
        draftOutputTarget,
        draftFilePath.trim(),
        draftLineTemplate.trim() || DEFAULT_APPEND_TEMPLATE,
        draftAppUrl.trim(),
      );
      if (result.status === "ok") {
        await refreshSettings();
        updateSetting("post_process_selected_prompt_id", result.data.id);
        setIsCreating(false);
      }
    } catch (error) {
      console.error("Failed to create prompt:", error);
    }
  };

  const handleUpdatePrompt = async () => {
    if (!selectedPromptId || !isDraftValid) return;

    try {
      await commands.updatePostProcessPrompt(
        selectedPromptId,
        draftName.trim(),
        draftText.trim(),
        parseCommaList(draftTriggers),
        draftUseLlm,
        draftOutputTarget,
        draftFilePath.trim(),
        draftLineTemplate.trim() || DEFAULT_APPEND_TEMPLATE,
        draftAppUrl.trim(),
      );
      await refreshSettings();
    } catch (error) {
      console.error("Failed to update prompt:", error);
    }
  };

  const handleDeletePrompt = async (promptId: string) => {
    if (!promptId) return;

    try {
      await commands.deletePostProcessPrompt(promptId);
      await refreshSettings();
      setIsCreating(false);
    } catch (error) {
      console.error("Failed to delete prompt:", error);
    }
  };

  const handleCancelCreate = () => {
    setIsCreating(false);
    syncDraftFromSelected(selectedPrompt);
  };

  const handleStartCreate = () => {
    setIsCreating(true);
    setDraftName("");
    setDraftText("");
    setDraftTriggers("");
    setDraftUseLlm(true);
    setDraftOutputTarget("paste");
    setDraftFilePath("");
    setDraftLineTemplate(DEFAULT_APPEND_TEMPLATE);
    setDraftAppUrl("");
  };

  const hasPrompts = prompts.length > 0;
  const isDirty =
    !!selectedPrompt &&
    (draftName.trim() !== selectedPrompt.name ||
      draftText.trim() !== selectedPrompt.prompt.trim() ||
      parseCommaList(draftTriggers).join("\0") !==
        (selectedPrompt.voice_triggers || []).join("\0") ||
      draftUseLlm !== (selectedPrompt.use_llm ?? true) ||
      draftOutputTarget !== (selectedPrompt.output_target ?? "paste") ||
      draftFilePath.trim() !== (selectedPrompt.output_file_path ?? "").trim() ||
      (draftLineTemplate.trim() || DEFAULT_APPEND_TEMPLATE) !==
        (selectedPrompt.append_line_template || DEFAULT_APPEND_TEMPLATE) ||
      draftAppUrl.trim() !== (selectedPrompt.app_url_template ?? "").trim());

  return (
    <SettingContainer
      title={t("settings.postProcessing.prompts.selectedPrompt.title")}
      description={t(
        "settings.postProcessing.prompts.selectedPrompt.description",
      )}
      descriptionMode="tooltip"
      layout="stacked"
      grouped={true}
    >
      <div className="space-y-3">
        <div className="flex gap-2 min-w-0">
          <Dropdown
            selectedValue={selectedPromptId || null}
            options={prompts.map((p) => ({
              value: p.id,
              label: p.name,
            }))}
            onSelect={(value) => handlePromptSelect(value)}
            placeholder={
              prompts.length === 0
                ? t("settings.postProcessing.prompts.noPrompts")
                : t("settings.postProcessing.prompts.selectPrompt")
            }
            disabled={
              isUpdating("post_process_selected_prompt_id") || isCreating
            }
            className="flex-1 min-w-0"
          />
          <Button
            onClick={handleStartCreate}
            variant="primary"
            size="md"
            disabled={isCreating}
            className="shrink-0"
          >
            {t("settings.postProcessing.prompts.createNew")}
          </Button>
        </div>

        {!isCreating && hasPrompts && selectedPrompt && (
          <div className="space-y-3">
            <PromptEditorFields
              draftName={draftName}
              setDraftName={setDraftName}
              draftText={draftText}
              setDraftText={setDraftText}
              draftTriggers={draftTriggers}
              setDraftTriggers={setDraftTriggers}
              draftUseLlm={draftUseLlm}
              setDraftUseLlm={setDraftUseLlm}
              draftOutputTarget={draftOutputTarget}
              setDraftOutputTarget={setDraftOutputTarget}
              draftFilePath={draftFilePath}
              setDraftFilePath={setDraftFilePath}
              draftLineTemplate={draftLineTemplate}
              setDraftLineTemplate={setDraftLineTemplate}
              draftAppUrl={draftAppUrl}
              setDraftAppUrl={setDraftAppUrl}
              onBrowseFile={() => void handleBrowseOutputFile()}
            />

            <div className="flex gap-2 pt-2">
              <Button
                onClick={handleUpdatePrompt}
                variant="primary"
                size="md"
                disabled={!isDraftValid || !isDirty}
              >
                {t("settings.postProcessing.prompts.updatePrompt")}
              </Button>
              <Button
                onClick={() => handleDeletePrompt(selectedPromptId)}
                variant="secondary"
                size="md"
                disabled={!selectedPromptId || prompts.length <= 1}
              >
                {t("settings.postProcessing.prompts.deletePrompt")}
              </Button>
            </div>
          </div>
        )}

        {!isCreating && !selectedPrompt && (
          <div className="p-3 bg-wash rounded-md border border-line">
            <p className="text-sm text-ink-3">
              {hasPrompts
                ? t("settings.postProcessing.prompts.selectToEdit")
                : t("settings.postProcessing.prompts.createFirst")}
            </p>
          </div>
        )}

        {isCreating && (
          <div className="space-y-3">
            <PromptEditorFields
              draftName={draftName}
              setDraftName={setDraftName}
              draftText={draftText}
              setDraftText={setDraftText}
              draftTriggers={draftTriggers}
              setDraftTriggers={setDraftTriggers}
              draftUseLlm={draftUseLlm}
              setDraftUseLlm={setDraftUseLlm}
              draftOutputTarget={draftOutputTarget}
              setDraftOutputTarget={setDraftOutputTarget}
              draftFilePath={draftFilePath}
              setDraftFilePath={setDraftFilePath}
              draftLineTemplate={draftLineTemplate}
              setDraftLineTemplate={setDraftLineTemplate}
              draftAppUrl={draftAppUrl}
              setDraftAppUrl={setDraftAppUrl}
              onBrowseFile={() => void handleBrowseOutputFile()}
            />

            <div className="flex gap-2 pt-2">
              <Button
                onClick={handleCreatePrompt}
                variant="primary"
                size="md"
                disabled={!isDraftValid}
              >
                {t("settings.postProcessing.prompts.createPrompt")}
              </Button>
              <Button
                onClick={handleCancelCreate}
                variant="secondary"
                size="md"
              >
                {t("settings.postProcessing.prompts.cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </SettingContainer>
  );
};

export const PostProcessingSettingsApi = React.memo(
  PostProcessingSettingsApiComponent,
);
PostProcessingSettingsApi.displayName = "PostProcessingSettingsApi";

export const PostProcessingSettingsPrompts = React.memo(
  PostProcessingSettingsPromptsComponent,
);
PostProcessingSettingsPrompts.displayName = "PostProcessingSettingsPrompts";

const POST_PROCESS_SLOTS = [
  "transcribe_with_post_process",
  "transcribe_with_post_process_2",
  "transcribe_with_post_process_3",
  "transcribe_with_post_process_4",
] as const;

const PostProcessSlotRow: React.FC<{
  slotId: string;
  slotNumber: number;
  grouped?: boolean;
}> = ({ slotId, slotNumber, grouped = true }) => {
  const { t } = useTranslation();
  const osType = useOsType();
  const { getSetting, resetBinding, refreshSettings, isUpdating, settings } =
    useSettings();
  const { capturing, partial, start, cancel } = useShortcutCapture(
    slotId,
    osType,
  );
  const shortcutRef = useRef<HTMLDivElement | null>(null);
  const [updatingPrompt, setUpdatingPrompt] = useState(false);

  usePressAway(capturing, shortcutRef, cancel);

  const bindings = getSetting("bindings") || {};
  const binding = bindings[slotId];
  const prompts = settings?.post_process_prompts || [];
  const slotPrompts = settings?.post_process_slot_prompts || {};
  const fallbackPromptId =
    settings?.post_process_selected_prompt_id ?? prompts[0]?.id ?? null;
  const assignedPromptId = slotPrompts[slotId] ?? fallbackPromptId;
  const assignedPrompt = prompts.find((p) => p.id === assignedPromptId) || null;

  const isPrimary = slotNumber === 1;
  const title = isPrimary
    ? t("settings.postProcessing.slots.primaryTitle")
    : t("settings.postProcessing.slots.slotTitle", { number: slotNumber });
  const description = isPrimary
    ? t("settings.postProcessing.slots.primaryDescription")
    : t("settings.postProcessing.slots.slotDescription", {
        number: slotNumber,
      });

  const handlePromptChange = async (promptId: string) => {
    setUpdatingPrompt(true);
    try {
      const res = await commands.setPostProcessSlotPrompt(slotId, promptId);
      if (res.status === "ok") {
        await refreshSettings();
      } else {
        notify({ title: res.error });
      }
    } finally {
      setUpdatingPrompt(false);
    }
  };

  return (
    <SettingContainer
      title={title}
      description={description}
      descriptionMode="tooltip"
      grouped={grouped}
      layout="horizontal"
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className="flex items-center space-x-1">
          {capturing ? (
            <div
              ref={shortcutRef}
              className="px-2 py-1 text-sm font-semibold border border-logo-primary bg-logo-primary/20 rounded-md"
            >
              {partial
                ? formatKeyCombination(partial, osType)
                : t("settings.general.shortcut.pressKeys")}
            </div>
          ) : (
            <div
              className={`px-2 py-1 text-sm font-semibold bg-wash border border-line-strong hover:bg-logo-primary/10 rounded-md cursor-pointer hover:border-logo-primary ${
                binding?.current_binding ? "" : "text-ink-3"
              }`}
              onClick={start}
            >
              {binding?.current_binding
                ? formatKeyCombination(binding.current_binding, osType)
                : t("settings.general.shortcut.unassigned")}
            </div>
          )}
          <ResetButton
            ariaLabel={t("common.resetSetting", { setting: title })}
            onClick={() => void resetBinding(slotId)}
            disabled={isUpdating(`binding_${slotId}`)}
          />
        </div>

        <Dropdown
          options={prompts.map((p) => ({
            value: p.id,
            label: p.name,
          }))}
          selectedValue={assignedPromptId}
          onSelect={(value) => void handlePromptChange(value)}
          placeholder={
            prompts.length === 0
              ? t("settings.postProcessing.prompts.noPrompts")
              : t("settings.postProcessing.prompts.selectPrompt")
          }
          disabled={prompts.length === 0 || updatingPrompt}
          className="min-w-36 max-w-48"
        />
      </div>
      {assignedPrompt?.voice_triggers &&
        assignedPrompt.voice_triggers.length > 0 && (
          <p className="mt-1 text-xs text-ink-3 text-right">
            {t("settings.postProcessing.prompts.voiceTriggerBadge", {
              triggers: assignedPrompt.voice_triggers.join(", "),
            })}
          </p>
        )}
    </SettingContainer>
  );
};

export const PostProcessingSettings: React.FC = () => {
  const { t } = useTranslation();
  const { getSetting, updateSetting, isUpdating } = useSettings();
  const injectDictionary = getSetting("post_process_inject_dictionary") ?? true;
  const injectDigitalSelf =
    getSetting("post_process_inject_digital_self") ?? false;
  const rewriteSelectedText =
    getSetting("post_process_rewrite_selected_text") ?? true;
  const voiceTriggerEnabled = getSetting("voice_trigger_enabled") ?? true;
  const wakeWords = getSetting("voice_trigger_wake_words") ?? [
    "자비스",
    "Jarvis",
  ];
  const [wakeWordsInput, setWakeWordsInput] = useState(
    joinCommaList(wakeWords),
  );

  useEffect(() => {
    setWakeWordsInput(joinCommaList(wakeWords));
  }, [joinCommaList(wakeWords)]);

  const commitWakeWords = () => {
    const parsed = parseCommaList(wakeWordsInput);
    if (parsed.join("\0") !== wakeWords.join("\0")) {
      void updateSetting("voice_trigger_wake_words", parsed);
    }
  };

  return (
    <div className="max-w-3xl w-full mx-auto space-y-6">
      <SettingsGroup title={t("settings.postProcessing.voiceTriggers.title")}>
        <ToggleSwitch
          checked={voiceTriggerEnabled}
          onChange={(enabled) =>
            updateSetting("voice_trigger_enabled", enabled)
          }
          isUpdating={isUpdating("voice_trigger_enabled")}
          label={t("settings.postProcessing.voiceTriggers.enabled.title")}
          description={t(
            "settings.postProcessing.voiceTriggers.enabled.description",
          )}
          descriptionMode="tooltip"
          grouped={true}
        />
        <SettingContainer
          title={t("settings.postProcessing.voiceTriggers.wakeWords.title")}
          description={t(
            "settings.postProcessing.voiceTriggers.wakeWords.description",
          )}
          descriptionMode="tooltip"
          grouped={true}
          layout="horizontal"
        >
          <Input
            type="text"
            value={wakeWordsInput}
            onChange={(e) => setWakeWordsInput(e.target.value)}
            onBlur={commitWakeWords}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
            placeholder={t(
              "settings.postProcessing.voiceTriggers.wakeWords.placeholder",
            )}
            disabled={isUpdating("voice_trigger_wake_words")}
            variant="compact"
            className="w-56"
          />
        </SettingContainer>
      </SettingsGroup>

      <SettingsGroup title={t("settings.postProcessing.slots.groupTitle")}>
        {POST_PROCESS_SLOTS.map((slotId, idx) => (
          <PostProcessSlotRow
            key={slotId}
            slotId={slotId}
            slotNumber={idx + 1}
            grouped={true}
          />
        ))}
        <ToggleSwitch
          checked={rewriteSelectedText}
          onChange={(enabled) =>
            updateSetting("post_process_rewrite_selected_text", enabled)
          }
          isUpdating={isUpdating("post_process_rewrite_selected_text")}
          label={t("settings.postProcessing.slots.rewriteSelectedText.title")}
          description={t(
            "settings.postProcessing.slots.rewriteSelectedText.description",
          )}
          descriptionMode="tooltip"
          grouped={true}
        />
      </SettingsGroup>

      <SettingsGroup title={t("settings.postProcessing.context.title")}>
        <ToggleSwitch
          checked={injectDictionary}
          onChange={(enabled) =>
            updateSetting("post_process_inject_dictionary", enabled)
          }
          isUpdating={isUpdating("post_process_inject_dictionary")}
          label={t("settings.postProcessing.context.injectDictionary.title")}
          description={t(
            "settings.postProcessing.context.injectDictionary.description",
          )}
          descriptionMode="tooltip"
          grouped={true}
        />
        <ToggleSwitch
          checked={injectDigitalSelf}
          onChange={(enabled) =>
            updateSetting("post_process_inject_digital_self", enabled)
          }
          isUpdating={isUpdating("post_process_inject_digital_self")}
          label={t("settings.postProcessing.context.injectDigitalSelf.title")}
          description={t(
            "settings.postProcessing.context.injectDigitalSelf.description",
          )}
          descriptionMode="tooltip"
          grouped={true}
        />
      </SettingsGroup>

      <SettingsGroup title={t("settings.postProcessing.api.title")}>
        <PostProcessingSettingsApi />
      </SettingsGroup>

      <SettingsGroup title={t("settings.postProcessing.prompts.title")}>
        <PostProcessingSettingsPrompts />
      </SettingsGroup>
    </div>
  );
};

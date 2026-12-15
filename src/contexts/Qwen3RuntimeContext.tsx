import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  LocalTtsQwen3DownloadProgress,
  LocalTtsQwen3ProfileSetup,
  LocalTtsQwen3Setup,
} from "../electron";
import {
  getDefaultQwen3Profile,
  getQwen3Profile,
  getQwen3Profiles,
  QWEN3_LANGUAGES,
  QWEN3_SPEAKERS,
  type Qwen3Mode,
  type Qwen3Profile,
} from "../../electron/qwen3Profiles";
import {
  QWEN3_MAX_NEW_TOKENS_PER_PASSAGE,
  QWEN3_MAX_SEED,
  QWEN3_MIN_NEW_TOKENS,
} from "../../electron/localTtsLimits";
import { getInitialEngineSettings, persistEngineSettings } from "../lib/appState";

export const QWEN3_DEFAULT_MAX_NEW_TOKENS = QWEN3_MAX_NEW_TOKENS_PER_PASSAGE;

/**
 * VoiceDesign's instruction describes the whole voice while CustomVoice's only
 * styles a fixed speaker, so each mode keeps its own text: switching profiles
 * never turns a voice description into a style hint or the reverse.
 */
type Qwen3InstructMode = Extract<Qwen3Mode, "customVoice" | "voiceDesign">;

interface ModelPathSelection {
  path: string;
  readiness: Qwen3RuntimeSettings["readiness"];
}

function instructMode(mode: Qwen3Mode): Qwen3InstructMode | null {
  return mode === "customVoice" || mode === "voiceDesign" ? mode : null;
}

export const QWEN3_MIN_TEMPERATURE = 0;
export const QWEN3_MAX_TEMPERATURE = 2;
export const QWEN3_MIN_TOP_K = 1;
export const QWEN3_MAX_TOP_K = 1_000;

export interface Qwen3RuntimeSettings {
  profile: Qwen3Profile;
  modelPath: string;
  readiness: "missing" | "structural" | "verified";
  speaker: string;
  language: string;
  /** The selected profile's instruction; always empty for voice cloning. */
  instruct: string;
  temperature: number;
  topK: number;
  /** Per-passage codec-token limit; the bridge never exceeds 384 per passage. */
  maxNewTokens: number;
  /** Fixed sampling seed for repeatable output, or null for random sampling. */
  seed: number | null;
  referenceAudioName: string;
  referenceAudioBase64: string | null;
  referenceAudioSignature: string;
  /** Clip length read from the WAV header, or null when unknown. */
  referenceAudioDurationSec: number | null;
  referenceText: string;
}

interface Qwen3RuntimeContextValue extends Qwen3RuntimeSettings {
  available: boolean;
  profiles: readonly Qwen3Profile[];
  profileSetup: LocalTtsQwen3ProfileSetup | null;
  setup: LocalTtsQwen3Setup | null;
  setupBusy: boolean;
  downloadBusy: boolean;
  downloadProgress: LocalTtsQwen3DownloadProgress | null;
  error: string | null;
  setProfileRepo: (repo: string) => void;
  setModelPath: (path: string) => void;
  setSpeaker: (speaker: string) => void;
  setLanguage: (language: string) => void;
  setInstruct: (instruct: string) => void;
  setTemperature: (temperature: number) => void;
  setTopK: (topK: number) => void;
  setMaxNewTokens: (maxNewTokens: number) => void;
  setSeed: (seed: number | null) => void;
  setReferenceAudio: (
    name: string,
    base64: string | null,
    signature?: string,
    durationSec?: number | null,
  ) => void;
  setReferenceText: (text: string) => void;
  refreshSetup: () => Promise<void>;
  downloadModel: () => Promise<void>;
  /** Switch to `repo` and download it, as picking it and pressing Download would. */
  installModel: (repo: string) => void;
  chooseModelPath: () => Promise<void>;
  clearError: () => void;
}

const Qwen3RuntimeContext = createContext<Qwen3RuntimeContextValue | null>(null);

function clamp(value: number, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function Qwen3RuntimeProvider({ children }: { children: ReactNode }) {
  const platform = window.electron?.platform;
  const arch = window.electron?.arch;
  const profiles = useMemo(() => getQwen3Profiles(platform, arch), [arch, platform]);
  const defaultProfile = useMemo(() => {
    try {
      return getDefaultQwen3Profile(platform, arch);
    } catch {
      return getDefaultQwen3Profile("darwin", "arm64");
    }
  }, [arch, platform]);
  // What the last session chose, already validated and clamped. The model
  // path and the clone reference are never stored: the path is re-resolved
  // from the setup inventory and a reference clip stays in memory only.
  const [saved] = useState(() => getInitialEngineSettings().qwen3);
  const [profile, setProfile] = useState<Qwen3Profile>(() => {
    const repo = saved.profileRepo;
    const restored = repo && profiles.some((candidate) => candidate.repo === repo) ? getQwen3Profile(repo) : null;
    return restored ?? defaultProfile;
  });
  const [modelPath, setModelPathState] = useState("");
  const [readiness, setReadiness] = useState<Qwen3RuntimeSettings["readiness"]>("missing");
  const [speaker, setSpeakerState] = useState<string>(saved.speaker);
  const [language, setLanguageState] = useState<string>(saved.language);
  const [instructByMode, setInstructByMode] = useState<Record<Qwen3InstructMode, string>>(saved.instructByMode);
  const [temperature, setTemperatureState] = useState(saved.temperature);
  const [topK, setTopKState] = useState(saved.topK);
  const [maxNewTokens, setMaxNewTokensState] = useState(saved.maxNewTokens);
  const [seed, setSeedState] = useState<number | null>(saved.seed);
  const [referenceAudioName, setReferenceAudioName] = useState("");
  const [referenceAudioBase64, setReferenceAudioBase64] = useState<string | null>(null);
  const [referenceAudioSignature, setReferenceAudioSignature] = useState("");
  const [referenceAudioDurationSec, setReferenceAudioDurationSec] = useState<number | null>(null);
  const [referenceText, setReferenceText] = useState("");
  const [setup, setSetup] = useState<LocalTtsQwen3Setup | null>(null);
  // A refresh the user asked for. The first read of a profile's inventory is
  // not stored here: it is pending until `setupLoadedRepo` names the profile,
  // so starting it writes no state from the effect that starts it.
  const [setupRefreshing, setSetupRefreshing] = useState(false);
  const [setupLoadedRepo, setSetupLoadedRepo] = useState<string | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<LocalTtsQwen3DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const setupVersionRef = useRef(0);
  const modelPathOperationVersionRef = useRef(0);
  const downloadVersionRef = useRef(0);
  // The repo whose download is in flight, so asking to install it again joins
  // that download instead of starting a second one.
  const downloadingRepoRef = useRef<string | null>(null);
  // A setup refresh describes managed downloads. Explicit external selections
  // belong to the user and survive inventory refreshes and profile switches.
  const modelPathOverridesRef = useRef(new Map<string, ModelPathSelection>());

  const available = !!window.electron?.localTts && profiles.length > 0;
  const setupBusy = setupRefreshing
    || (available && !!window.electron?.localTts?.getQwen3Setup && setupLoadedRepo !== profile.repo);
  const profileSetup = useMemo(
    () => setup?.profiles.find((candidate) => candidate.repo === profile.repo) ?? null,
    [profile.repo, setup],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applyProfileSetup = useCallback((selected: Qwen3Profile, nextSetup: LocalTtsQwen3Setup) => {
    const override = modelPathOverridesRef.current.get(selected.repo);
    if (override) {
      setModelPathState(override.path);
      setReadiness(override.readiness);
      return;
    }
    const entry = nextSetup.profiles.find((candidate) => candidate.repo === selected.repo);
    if (!entry) {
      setModelPathState("");
      setReadiness("missing");
      return;
    }
    setModelPathState(entry.modelDir);
    setReadiness(entry.readiness);
  }, []);

  // `target` is the profile being switched to when the switch has not rendered yet.
  const fetchSetup = useCallback((target: Qwen3Profile = profile): Promise<void> => {
    const bridge = window.electron?.localTts;
    if (!bridge?.getQwen3Setup) return Promise.resolve();
    const version = ++setupVersionRef.current;
    const isCurrent = () => mountedRef.current && version === setupVersionRef.current;
    return bridge.getQwen3Setup({ modelRepo: target.repo })
      .then((nextSetup) => {
        if (!isCurrent()) return;
        setSetup(nextSetup);
        applyProfileSetup(target, nextSetup);
      })
      .catch((nextError: unknown) => {
        if (isCurrent()) setError(errorMessage(nextError));
      })
      .finally(() => {
        if (!isCurrent()) return;
        setSetupRefreshing(false);
        setSetupLoadedRepo(target.repo);
      });
  }, [applyProfileSetup, profile]);

  const refreshSetup = useCallback(async (target?: Qwen3Profile) => {
    if (!window.electron?.localTts?.getQwen3Setup) return;
    setSetupRefreshing(true);
    setError(null);
    await fetchSetup(target);
  }, [fetchSetup]);

  // A later operation on the profile (a path, a download) answers what a
  // pending read would have: its result is no longer awaited.
  const supersedeSetup = useCallback((repo: string = profile.repo) => {
    setupVersionRef.current += 1;
    setSetupRefreshing(false);
    setSetupLoadedRepo(repo);
  }, [profile.repo]);

  useEffect(() => {
    if (available) void fetchSetup();
  }, [available, fetchSetup]);

  useEffect(() => {
    if (!available) return;
    const timeoutId = window.setTimeout(() => {
      persistEngineSettings({
        qwen3: {
          // The platform default is stored as null so it follows the default.
          profileRepo: profile.repo === defaultProfile.repo ? null : profile.repo,
          speaker,
          language,
          instructByMode,
          temperature,
          topK,
          maxNewTokens,
          seed,
        },
      });
    }, 200);
    return () => window.clearTimeout(timeoutId);
  }, [available, defaultProfile.repo, instructByMode, language, maxNewTokens, profile.repo, seed, speaker, temperature, topK]);

  useEffect(() => {
    const subscribe = window.electron?.localTts?.subscribeQwen3DownloadProgress;
    if (!subscribe) return;
    return subscribe((progress) => {
      if (mountedRef.current && progress.modelRepo === profile.repo) setDownloadProgress(progress);
    });
  }, [profile.repo]);

  const setProfileRepo = useCallback((repo: string) => {
    const next = getQwen3Profile(repo);
    if (!next || !profiles.some((candidate) => candidate.repo === repo)) return;
    setupVersionRef.current += 1;
    setSetupRefreshing(false);
    modelPathOperationVersionRef.current += 1;
    downloadVersionRef.current += 1;
    // The switch drops the running download's result, so it no longer counts
    // as one to join; installing that repo again starts a renderer download,
    // which the main process joins to the transfer still in flight.
    downloadingRepoRef.current = null;
    setDownloadBusy(false);
    setProfile(next);
    setReferenceAudioName("");
    setReferenceAudioBase64(null);
    setReferenceAudioSignature("");
    setReferenceAudioDurationSec(null);
    setReferenceText("");
    const entry = setup?.profiles.find((candidate) => candidate.repo === repo);
    const override = modelPathOverridesRef.current.get(repo);
    setModelPathState(override?.path ?? entry?.modelDir ?? "");
    setReadiness(override?.readiness ?? entry?.readiness ?? "missing");
    setDownloadProgress(null);
    setError(null);
  }, [profiles, setup]);

  const setModelPath = useCallback((nextPath: string) => {
    supersedeSetup();
    modelPathOperationVersionRef.current += 1;
    setModelPathState(nextPath);
    const bundledPath = setup?.profiles.find((candidate) => candidate.repo === profile.repo)?.modelDir;
    const nextReadiness = !nextPath.trim()
      ? "missing"
      : nextPath.trim() === bundledPath ? profileSetup?.readiness ?? "missing" : "structural";
    if (nextPath.trim() === bundledPath) modelPathOverridesRef.current.delete(profile.repo);
    else modelPathOverridesRef.current.set(profile.repo, { path: nextPath, readiness: nextReadiness });
    setReadiness(nextReadiness);
  }, [profile.repo, profileSetup?.readiness, setup, supersedeSetup]);

  // `target` is the selected profile, or the one being switched to in the same event.
  const downloadProfile = useCallback(async (target: Qwen3Profile) => {
    const bridge = window.electron?.localTts;
    if (!bridge?.downloadQwen3Model) return;
    const operationVersion = ++modelPathOperationVersionRef.current;
    const downloadVersion = ++downloadVersionRef.current;
    supersedeSetup(target.repo);
    downloadingRepoRef.current = target.repo;
    setDownloadBusy(true);
    setDownloadProgress(null);
    setError(null);
    try {
      const result = await bridge.downloadQwen3Model({ modelRepo: target.repo });
      if (
        !mountedRef.current
        || operationVersion !== modelPathOperationVersionRef.current
        || downloadVersion !== downloadVersionRef.current
      ) return;
      modelPathOverridesRef.current.delete(target.repo);
      setModelPathState(result.modelDir);
      setReadiness(result.readiness);
      await refreshSetup(target);
    } catch (nextError) {
      if (mountedRef.current && downloadVersion === downloadVersionRef.current) {
        setError(errorMessage(nextError));
      }
    } finally {
      if (downloadVersion === downloadVersionRef.current) downloadingRepoRef.current = null;
      if (mountedRef.current && downloadVersion === downloadVersionRef.current) {
        setDownloadBusy(false);
      }
    }
  }, [refreshSetup, supersedeSetup]);

  const downloadModel = useCallback(() => downloadProfile(profile), [downloadProfile, profile]);

  const installModel = useCallback((repo: string) => {
    const next = getQwen3Profile(repo);
    if (!next || !profiles.some((candidate) => candidate.repo === repo)) return;
    // Switching first, so the download that follows is not superseded by it.
    if (next.repo !== profile.repo) setProfileRepo(repo);
    if (downloadingRepoRef.current === repo) return;
    void downloadProfile(next);
  }, [downloadProfile, profile.repo, profiles, setProfileRepo]);

  const chooseModelPath = useCallback(async () => {
    const bridge = window.electron?.localTts;
    if (!bridge?.chooseQwen3ModelDir) return;
    const operationVersion = ++modelPathOperationVersionRef.current;
    supersedeSetup();
    try {
      const result = await bridge.chooseQwen3ModelDir({ modelRepo: profile.repo });
      if (
        !mountedRef.current
        || operationVersion !== modelPathOperationVersionRef.current
        || !result.path
      ) return;
      const bundledPath = setup?.profiles.find((candidate) => candidate.repo === profile.repo)?.modelDir;
      if (result.path === bundledPath) modelPathOverridesRef.current.delete(profile.repo);
      else modelPathOverridesRef.current.set(profile.repo, {
        path: result.path,
        readiness: result.readiness ?? "missing",
      });
      setModelPathState(result.path);
      setReadiness(result.readiness ?? "missing");
      setError(result.readiness === "missing" ? result.reason ?? "The selected folder is not a compatible model." : null);
    } catch (nextError) {
      if (mountedRef.current && operationVersion === modelPathOperationVersionRef.current) {
        setError(errorMessage(nextError));
      }
    }
  }, [profile.repo, setup, supersedeSetup]);

  const setSpeaker = useCallback((nextSpeaker: string) => {
    if (QWEN3_SPEAKERS.includes(nextSpeaker as typeof QWEN3_SPEAKERS[number])) setSpeakerState(nextSpeaker);
  }, []);
  const setLanguage = useCallback((nextLanguage: string) => {
    if (QWEN3_LANGUAGES.includes(nextLanguage as typeof QWEN3_LANGUAGES[number])) setLanguageState(nextLanguage);
  }, []);
  const setTemperature = useCallback(
    (value: number) => setTemperatureState((current) => clamp(value, current, QWEN3_MIN_TEMPERATURE, QWEN3_MAX_TEMPERATURE)),
    [],
  );
  const setTopK = useCallback(
    (value: number) => setTopKState((current) => Math.round(clamp(value, current, QWEN3_MIN_TOP_K, QWEN3_MAX_TOP_K))),
    [],
  );
  const setMaxNewTokens = useCallback(
    (value: number) => setMaxNewTokensState((current) => Math.round(
      clamp(value, current, QWEN3_MIN_NEW_TOKENS, QWEN3_MAX_NEW_TOKENS_PER_PASSAGE),
    )),
    [],
  );
  const setSeed = useCallback((value: number | null) => {
    if (value === null) setSeedState(null);
    else if (Number.isFinite(value)) setSeedState(Math.round(clamp(value, 0, 0, QWEN3_MAX_SEED)));
  }, []);
  const activeInstructMode = instructMode(profile.mode);
  const instruct = activeInstructMode ? instructByMode[activeInstructMode] : "";
  const setInstruct = useCallback((nextInstruct: string) => {
    if (!activeInstructMode) return;
    setInstructByMode((current) => ({ ...current, [activeInstructMode]: nextInstruct }));
  }, [activeInstructMode]);
  const setReferenceAudio = useCallback((
    name: string,
    base64: string | null,
    signature = "",
    durationSec: number | null = null,
  ) => {
    setReferenceAudioName(name);
    setReferenceAudioBase64(base64);
    setReferenceAudioSignature(base64 ? signature : "");
    setReferenceAudioDurationSec(base64 ? durationSec : null);
  }, []);

  const value = useMemo<Qwen3RuntimeContextValue>(() => ({
    available,
    profiles,
    profile,
    modelPath,
    readiness,
    profileSetup,
    setup,
    setupBusy,
    downloadBusy,
    downloadProgress,
    error,
    speaker,
    language,
    instruct,
    temperature,
    topK,
    maxNewTokens,
    seed,
    referenceAudioName,
    referenceAudioBase64,
    referenceAudioSignature,
    referenceAudioDurationSec,
    referenceText,
    setProfileRepo,
    setModelPath,
    setSpeaker,
    setLanguage,
    setInstruct,
    setTemperature,
    setTopK,
    setMaxNewTokens,
    setSeed,
    setReferenceAudio,
    setReferenceText,
    refreshSetup,
    downloadModel,
    installModel,
    chooseModelPath,
    clearError: () => setError(null),
  }), [
    available, chooseModelPath, downloadBusy, downloadModel, downloadProgress, error, installModel, instruct, language,
    maxNewTokens, modelPath, profile, profileSetup, profiles, readiness, referenceAudioBase64,
    referenceAudioDurationSec, referenceAudioName, referenceAudioSignature, referenceText, refreshSetup, seed, setInstruct, setLanguage,
    setMaxNewTokens, setModelPath, setProfileRepo, setReferenceAudio, setSeed, setSpeaker, setTemperature, setTopK,
    setup, setupBusy, speaker, temperature, topK,
  ]);

  return <Qwen3RuntimeContext.Provider value={value}>{children}</Qwen3RuntimeContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useQwen3Runtime(): Qwen3RuntimeContextValue {
  const value = useContext(Qwen3RuntimeContext);
  if (!value) throw new Error("useQwen3Runtime must be used inside Qwen3RuntimeProvider.");
  return value;
}

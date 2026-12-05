import { resolveProviderModelSelection, type ModelSelection } from '../../api/capabilities.js';
import type { JobStopReason } from '../../core/job.js';
import { resolvePriceProfile, type PriceProfile } from '../../services/budget/index.js';
import type {
  ConnectivityStatus, JobReadinessArea, JobReadinessInput, JobReadinessReport,
  ReadinessDiagnostics, ToolRoundtripProbe,
} from './protocol.js';

function isValidPriceProfile(profile: PriceProfile): boolean {
  const numbers = [
    profile.inputPer1k,
    profile.outputPer1k,
    profile.cacheReadPer1k ?? 0,
    profile.cacheCreationPer1k ?? 0,
  ];
  return profile.currency === 'USD' && numbers.every((value) => Number.isFinite(value) && value >= 0);
}

function normalizeOllamaModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`;
}

export function evaluateModelSelection(
  input: Pick<JobReadinessInput, 'provider' | 'model' | 'modelExplicit'>,
  area: JobReadinessArea,
  { addBlocker, addWarning }: ReadinessDiagnostics,
): ModelSelection {
  const selection = resolveProviderModelSelection({
    provider: input.provider,
    requestedModel: input.model,
    modelExplicit: input.modelExplicit,
  });

  area.detail = `${selection.provider}/${selection.model} (${selection.source})`;
  if (selection.issue) {
    const codeByIssue = {
      'unknown-provider': 'provider_unknown',
      'provider-requires-explicit-model': 'model_requires_explicit_selection',
      'incompatible-explicit-model': 'model_incompatible_with_provider',
    } as const;
    const reason: JobStopReason =
      selection.issue.code === 'provider-requires-explicit-model' ? 'needs_input' : 'provider_error';
    addBlocker(
      codeByIssue[selection.issue.code],
      reason,
      selection.issue.detail,
      selection.issue.fix,
    );
    area.ok = false;
  }
  if (selection.replacedModel) {
    addWarning(
      'provider_default_selected',
      `Requested model "${selection.replacedModel}" was not inherited by provider ` +
        `"${selection.provider}"; using the provider default "${selection.model}".`,
    );
  }
  return selection;
}

export function evaluateLocalModel(
  selection: ModelSelection,
  ollamaModels: readonly string[] | null | undefined,
  strict: boolean,
  area: JobReadinessArea,
  { addBlocker, addWarning }: ReadinessDiagnostics,
): void {
  if (selection.provider === 'ollama' && selection.model) {
    if (ollamaModels === undefined || ollamaModels === null) {
      const detail =
        `Local Ollama model presence could not be inspected offline for "${selection.model}". ` +
        'Readiness never runs `ollama list`/`ollama pull` on its own.';
      if (strict) {
        addBlocker(
          'ollama_models_unverified',
          'needs_input',
          detail,
          'Run `ollama list` yourself and pass the installed model with --model; readiness will not pull it.',
        );
        area.ok = false;
      } else {
        addWarning('ollama_models_unverified', detail);
      }
    } else {
      const installed = ollamaModels.map(normalizeOllamaModel);
      if (!installed.includes(normalizeOllamaModel(selection.model))) {
        addBlocker(
          'ollama_model_missing',
          'provider_error',
          `Ollama model "${selection.model}" is not installed locally` +
            `${installed.length > 0 ? ` (installed: ${installed.join(', ')})` : ' (no models installed)'}.`,
          `Run "ollama pull ${selection.model}" yourself, or pass --model with an installed model; ` +
            'readiness never pulls models automatically.',
        );
        area.ok = false;
      }
    }
  }
}

export function evaluatePricing(
  selection: ModelSelection,
  strictDollar: boolean,
  priceProfiles: readonly PriceProfile[] | undefined,
  area: JobReadinessArea,
  { addBlocker }: ReadinessDiagnostics,
): void {
  const profile =
    priceProfiles && priceProfiles.length > 0
      ? resolvePriceProfile(priceProfiles, selection.provider, selection.model)
      : undefined;
  if (strictDollar) {
    if (!profile) {
      addBlocker(
        'price_profile_missing',
        'needs_input',
        `Strict-dollar mode has no versioned price profile for "${selection.provider}/${selection.model}".`,
        'Add a versioned price profile for this provider/model or disable strict-dollar mode.',
      );
      area.ok = false;
    } else if (!isValidPriceProfile(profile)) {
      addBlocker(
        'price_profile_invalid',
        'needs_input',
        `Price profile "${profile.id}" is invalid (currency/rates must be finite, non-negative USD).`,
        'Fix the profile rates/currency; readiness will not invent a price.',
      );
      area.ok = false;
    }
  }
}

export function describeToolRoundtrip(roundtrip?: ToolRoundtripProbe): JobReadinessReport['toolRoundtrip'] {
  return {
    authorized: roundtrip?.authorized ?? false,
    performed: roundtrip?.performed ?? false,
    ok: roundtrip?.performed ? (roundtrip?.ok ?? false) : null,
  };
}

export function evaluateConnectivity(
  roundtrip: ToolRoundtripProbe | undefined,
  { addBlocker }: ReadinessDiagnostics,
): ConnectivityStatus {
  if (!roundtrip?.performed) return 'unverified';
  if (!roundtrip.authorized) {
    addBlocker(
      'tool_roundtrip_unauthorized',
      'permission_denied',
      'A provider tool roundtrip was performed without explicit operator authorization.',
      'Remove the probe or obtain explicit authorization before any provider tool request.',
    );
    return 'failed';
  }
  if (roundtrip.ok) return 'verified';

  addBlocker(
    'tool_roundtrip_failed',
    'provider_error',
    `The authorized provider tool roundtrip failed${roundtrip.detail ? `: ${roundtrip.detail}` : '.'}`,
    'Check credentials/connectivity for this provider, then re-run the authorized probe.',
  );
  return 'failed';
}

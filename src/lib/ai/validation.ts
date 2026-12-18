import {
  validateImageAttachmentIds,
  validatePreparedAttachments,
  validateStorageAttachmentIds,
  type PreparedAttachment,
} from '@/features/attachments/contracts';
import { githubStarterRepository, type GitHubRepository } from '@/features/plugins/github-starter';
import { isApiKey, isModel, isProvider, type Provider } from '@/lib/ai/provider-client';
import {
  DEFAULT_AUTOMATIC_MODEL_ID,
  isExplicitCatalogModelId,
  normalizeModelSelectionId,
} from '@/lib/models';
import { MODEL_IDS } from '@/lib/ai/types';
import type { ChatMessage, ChatRequest, ModelId, ValidationIssue } from '@/lib/ai/types';

export const MAX_MESSAGE_LENGTH = 32_000;

export type ResponseStylePreference = 'concise' | 'balanced' | 'detailed';

export type ValidatedChatRequest = ChatRequest & {
  /**
   * Server-derived from the inbound payload, never accepted as a client flag.
   * A visible picker model is exact: no provider, model, built-in, or local
   * fallback may replace it. Omitted/legacy profile requests remain automatic.
   */
  pinSelectedModel?: boolean;
  /**
   * Photo references resolved by the route before the engine runs. Present only
   * on an inbound request; never trusted as attachment content on its own.
   */
  imageAttachmentIds?: string[];
  githubReview?: GitHubRepository;
  systemInstructions?: string;
  /** User response-style preference (lower priority than the server rules). */
  responseStyle?: ResponseStylePreference;
  providerConfig?: { provider: Provider; apiKey?: string; upstreamModel?: string };
};

export type ChatValidationResult =
  { success: true; data: ValidatedChatRequest } | { success: false; errors: ValidationIssue[] };

const VALID_ROLES = ['system', 'user', 'assistant'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeModelId(value: string): ModelId | undefined {
  const normalized = normalizeModelSelectionId(value);
  return normalized && MODEL_IDS.includes(normalized as ModelId)
    ? (normalized as ModelId)
    : undefined;
}

/** Validate and normalize an untrusted POST /api/chat JSON payload. */
export function validateChatRequest(
  payload: unknown,
  headers = new Headers(),
): ChatValidationResult {
  const errors: ValidationIssue[] = [];

  if (!isRecord(payload)) {
    return {
      success: false,
      errors: [
        {
          path: '',
          code: 'invalid_type',
          message: 'Request body must be a JSON object.',
        },
      ],
    };
  }

  const messages: ChatMessage[] = [];
  const rawMessages = payload.messages;

  if (!Array.isArray(rawMessages)) {
    errors.push({
      path: 'messages',
      code: 'invalid_type',
      message: 'Messages must be an array.',
    });
  } else if (rawMessages.length === 0) {
    errors.push({
      path: 'messages',
      code: 'too_small',
      message: 'At least one message is required.',
    });
  } else {
    rawMessages.forEach((rawMessage, index) => {
      const path = `messages[${index}]`;

      if (!isRecord(rawMessage)) {
        errors.push({
          path,
          code: 'invalid_type',
          message: 'Each message must be an object.',
        });
        return;
      }

      const role = rawMessage.role;
      const content = rawMessage.content;
      let isValidMessage = true;

      if (typeof role !== 'string' || !VALID_ROLES.includes(role as (typeof VALID_ROLES)[number])) {
        errors.push({
          path: `${path}.role`,
          code: 'invalid_role',
          message: 'Role must be system, user, or assistant.',
        });
        isValidMessage = false;
      }

      if (typeof content !== 'string') {
        errors.push({
          path: `${path}.content`,
          code: 'invalid_type',
          message: 'Message content must be a string.',
        });
        isValidMessage = false;
      } else {
        if (content.trim().length === 0) {
          errors.push({
            path: `${path}.content`,
            code: 'too_small',
            message: 'Message content must not be empty.',
          });
          isValidMessage = false;
        }

        if (content.length > MAX_MESSAGE_LENGTH) {
          errors.push({
            path: `${path}.content`,
            code: 'too_big',
            message: `Message content must not exceed ${MAX_MESSAGE_LENGTH} characters.`,
          });
          isValidMessage = false;
        }
      }

      if (isValidMessage) {
        messages.push({ role: role as ChatMessage['role'], content: content as string });
      }
    });
  }

  // No modelId means the automatic product profile, not an implicit exact
  // selection of the catalog's display default.
  let modelId: ModelId = DEFAULT_AUTOMATIC_MODEL_ID;
  let pinSelectedModel = false;
  if (payload.modelId !== undefined) {
    if (typeof payload.modelId !== 'string') {
      errors.push({
        path: 'modelId',
        code: 'invalid_type',
        message: 'Model ID must be a string.',
      });
    } else {
      const normalized = normalizeModelId(payload.modelId);
      if (!normalized) {
        errors.push({
          path: 'modelId',
          code: 'invalid_model',
          message: 'Model ID is not available in the current catalog.',
        });
      } else {
        modelId = normalized;
        pinSelectedModel = isExplicitCatalogModelId(normalized);
      }
    }
  }

  // Derive this exclusively from the normalized inbound ID. In particular,
  // never trust a client-supplied pin flag: aliases and omitted requests stay
  // automatic, while explicitly naming even the default catalog entry is exact.

  let extendedThinking = false;
  if (payload.extendedThinking !== undefined) {
    if (typeof payload.extendedThinking !== 'boolean') {
      errors.push({
        path: 'extendedThinking',
        code: 'invalid_type',
        message: 'Extended thinking must be a boolean.',
      });
    } else {
      extendedThinking = payload.extendedThinking;
    }
  }

  let webSearch = false;
  if (payload.webSearch !== undefined) {
    if (typeof payload.webSearch !== 'boolean') {
      errors.push({
        path: 'webSearch',
        code: 'invalid_type',
        message: 'Web search must be a boolean.',
      });
    } else {
      webSearch = payload.webSearch;
    }
  }
  if (webSearch && !messages.some((message) => message.role === 'user' && message.content.trim())) {
    errors.push({
      path: 'messages',
      code: 'invalid_query',
      message: 'Web search requires a user message to search for.',
    });
  }

  let attachments: PreparedAttachment[] | undefined;
  if (payload.attachments !== undefined) {
    const prepared = validatePreparedAttachments(payload.attachments);
    if (!prepared.ok) {
      errors.push({
        path: 'attachments',
        code: prepared.code === 'PAYLOAD_TOO_LARGE' ? 'payload_too_large' : 'invalid_attachments',
        message: prepared.message,
      });
    } else {
      attachments = prepared.attachments.length ? prepared.attachments : undefined;
    }
  }

  /**
   * Directly uploaded photos travel as opaque ids, never as bytes. The route
   * hydrates them from private Storage after this structural validation.
   */
  let imageAttachmentIds: string[] | undefined;
  if (payload.imageAttachmentIds !== undefined) {
    const referenced = validateImageAttachmentIds(payload.imageAttachmentIds);
    if (!referenced.ok) {
      errors.push({
        path: 'imageAttachmentIds',
        code: 'invalid_attachments',
        message: referenced.message,
      });
    } else if (referenced.ids.length) {
      imageAttachmentIds = referenced.ids;
    }
  }

  /**
   * Newer clients send every directly uploaded file (any kind) through
   * `attachmentIds`. The union of both fields is what the route hydrates, so a
   * mixed request can never double-reference one asset.
   */
  let storageAttachmentIds: string[] | undefined;
  if (payload.attachmentIds !== undefined) {
    const referenced = validateStorageAttachmentIds(payload.attachmentIds);
    if (!referenced.ok) {
      errors.push({
        path: 'attachmentIds',
        code: 'invalid_attachments',
        message: referenced.message,
      });
    } else if (referenced.ids.length) {
      storageAttachmentIds = referenced.ids;
    }
  }
  let attachmentIds: string[] | undefined;
  if (storageAttachmentIds || imageAttachmentIds) {
    const seen = new Set<string>();
    attachmentIds = [];
    for (const id of [...(storageAttachmentIds ?? []), ...(imageAttachmentIds ?? [])]) {
      if (seen.has(id)) continue;
      seen.add(id);
      attachmentIds.push(id);
    }
    if (attachmentIds.length === 0) attachmentIds = undefined;
  }

  const latest = messages.at(-1);
  const hasAnyAttachment = Boolean(attachments || attachmentIds);
  const githubReview =
    latest?.role === 'user' && !webSearch && !hasAnyAttachment
      ? githubStarterRepository(latest.content, payload.githubReview)
      : undefined;
  if (payload.githubReview !== undefined && !githubReview) {
    errors.push({
      path: 'githubReview',
      code: 'invalid_github_review',
      message: 'Select a valid owner/repo for the GitHub review.',
    });
  }

  const instruction = payload.systemInstructions;
  if (
    instruction !== undefined &&
    (typeof instruction !== 'string' || instruction.length > MAX_MESSAGE_LENGTH)
  ) {
    errors.push({
      path: 'systemInstructions',
      code: 'invalid_instructions',
      message: `System instructions must be a string of at most ${MAX_MESSAGE_LENGTH} characters.`,
    });
  }

  const RESPONSE_STYLES: readonly ResponseStylePreference[] = ['concise', 'balanced', 'detailed'];
  let responseStyle: ResponseStylePreference | undefined;
  if (payload.responseStyle !== undefined) {
    if (
      typeof payload.responseStyle !== 'string' ||
      !RESPONSE_STYLES.includes(payload.responseStyle as ResponseStylePreference)
    ) {
      errors.push({
        path: 'responseStyle',
        code: 'invalid_response_style',
        message: 'Response style must be one of: concise, balanced, detailed.',
      });
    } else {
      responseStyle = payload.responseStyle as ResponseStylePreference;
    }
  }

  const config = payload.providerConfig;
  const body = isRecord(config) ? config : undefined;
  const headerProvider = headers.get('x-kavora-provider');
  const headerKey = headers.get('x-kavora-api-key');
  const headerModel = headers.get('x-kavora-model');
  const invalid = (path: string, message: string) =>
    errors.push({ path, code: 'invalid_provider_config', message });
  if (config !== undefined && !body)
    invalid('providerConfig', 'Provider configuration must be an object.');
  if (body && !isProvider(body.provider))
    invalid('providerConfig.provider', 'Select a supported provider.');
  if (body?.apiKey !== undefined && !isApiKey(body.apiKey))
    invalid('providerConfig.apiKey', 'Invalid API key format.');
  if (body?.upstreamModel !== undefined && !isModel(body.upstreamModel))
    invalid('providerConfig.upstreamModel', 'Invalid upstream model identifier.');
  if (headerProvider !== null && !isProvider(headerProvider))
    invalid('x-kavora-provider', 'Select a supported provider.');
  if (headerKey !== null && !isApiKey(headerKey))
    invalid('x-kavora-api-key', 'Invalid API key format.');
  if (headerModel !== null && !isModel(headerModel))
    invalid('x-kavora-model', 'Invalid upstream model identifier.');
  if (headerProvider !== null && body && body.provider !== headerProvider) {
    invalid('x-kavora-provider', 'Header and body providers must agree.');
  }
  const provider = headerProvider ?? body?.provider;
  if ((headerKey !== null || headerModel !== null) && !isProvider(provider)) {
    invalid('x-kavora-provider', 'A provider is required for a runtime key or model.');
  }
  const apiKey = headerKey ?? body?.apiKey;
  const upstreamModel = headerModel ?? body?.upstreamModel;

  if (errors.length > 0) return { success: false, errors };

  return {
    success: true,
    data: {
      messages,
      modelId,
      pinSelectedModel,
      extendedThinking,
      webSearch,
      ...(attachments ? { attachments } : {}),
      ...(imageAttachmentIds ? { imageAttachmentIds } : {}),
      ...(attachmentIds ? { attachmentIds } : {}),
      ...(githubReview ? { githubReview } : {}),
      systemInstructions: typeof instruction === 'string' ? instruction.trim() : undefined,
      responseStyle,
      providerConfig: isProvider(provider)
        ? {
            provider,
            apiKey: isApiKey(apiKey) ? apiKey : undefined,
            upstreamModel: isModel(upstreamModel) ? upstreamModel : undefined,
          }
        : undefined,
    },
  };
}

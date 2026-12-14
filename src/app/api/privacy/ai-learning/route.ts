import { NextResponse } from 'next/server';
import { NO_STORE_HEADERS } from '@/server/db/repository';
import { withRequestOwner } from '@/server/db/request-owner';
import { isSupabaseConfigured } from '@/server/supabase/client';
import {
  kciePreferencePatchSchema,
  type KciePreference,
} from '@/lib/ai/kcie/contracts';
import {
  getKciePreference,
  setKciePreference,
} from '@/server/kcie/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4_096;

const DEFAULT_DISABLED_PREFERENCE: KciePreference = {
  enabled: false,
  consentVersion: null,
  consentedAt: null,
  updatedAt: null,
};

function errorJson(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: NO_STORE_HEADERS },
  );
}

export async function GET(request: Request) {
  return withRequestOwner(
    request,
    async (ownerId) => {
      if (!isSupabaseConfigured()) {
        if (process.env.NODE_ENV === 'production') {
          return errorJson(
            503,
            'PERSISTENCE_UNAVAILABLE',
            'Privacy preferences are temporarily unavailable.',
          );
        }
        return NextResponse.json({
          ok: true,
          preference: DEFAULT_DISABLED_PREFERENCE,
        });
      }

      const result = await getKciePreference(ownerId, { signal: request.signal });
      if (!result.ok) {
        return errorJson(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Privacy preferences could not be loaded.',
        );
      }

      return NextResponse.json({
        ok: true,
        preference: result.data,
      });
    },
    { operation: 'read' },
  );
}

export async function PATCH(request: Request) {
  return withRequestOwner(
    request,
    async (ownerId) => {
      if (!isSupabaseConfigured()) {
        return errorJson(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Privacy preferences cannot be updated right now.',
        );
      }

      let rawBody = '';
      try {
        rawBody = await request.text();
      } catch {
        return errorJson(400, 'INVALID_REQUEST', 'Invalid request body.');
      }

      if (!rawBody || Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
        return errorJson(
          400,
          'INVALID_REQUEST',
          'Request body is empty or exceeds the maximum size.',
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return errorJson(
          400,
          'INVALID_JSON',
          'Request body must be valid JSON.',
        );
      }

      const validated = kciePreferencePatchSchema.safeParse(parsedJson);
      if (!validated.success) {
        return errorJson(
          400,
          'VALIDATION_ERROR',
          'Invalid privacy preference payload.',
        );
      }

      const result = await setKciePreference(
        ownerId,
        validated.data.enabled,
        validated.data.consentVersion ?? 'v1',
        { signal: request.signal },
      );
      if (!result.ok) {
        return errorJson(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Privacy preferences could not be saved.',
        );
      }

      return NextResponse.json({
        ok: true,
        preference: result.data,
      });
    },
    { operation: 'write' },
  );
}

import { NextRequest, NextResponse } from 'next/server';
import { backendFetch } from '@/lib/api-client';

const FLOWS = new Set(['signup', 'login']);
const STEPS = new Set(['options', 'verify']);

// The visitor's address as nginx saw it (X-Real-IP is set by nginx, never taken from the client).
function clientIp(req: NextRequest): string {
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').map(s => s.trim()).filter(Boolean);
  return forwarded?.[forwarded.length - 1] || 'unknown';
}

// POST /api/passkeys/{signup|login}/{options|verify} — before any Firebase session exists. The key
// service checks the passkey and answers with a custom token; it limits attempts per visitor.
export async function POST(req: NextRequest, { params }: { params: Promise<{ flow: string; step: string }> }) {
  const { flow, step } = await params;
  if (!FLOWS.has(flow) || !STEPS.has(step)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  const body = await req.json().catch(() => ({}));
  const res = await backendFetch(`/api/passkeys/${flow}/${step}`, {
    method: 'POST',
    headers: { 'X-Client-IP': clientIp(req) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: 'The passkey request failed' }));
  const response = NextResponse.json(data, { status: res.status });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

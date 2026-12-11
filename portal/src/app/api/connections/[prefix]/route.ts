import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { backendFetch } from '@/lib/api-client';

// DELETE /api/connections/:prefix — revoke user's own key
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ prefix: string }> }
) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const { prefix } = await params;
  const token = req.headers.get('authorization')!.slice(7);

  const res = await backendFetch(`/api/user/keys/${encodeURIComponent(prefix)}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

// GET /api/connections/:prefix — a connection's settings for the edit form (secrets are never returned)
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ prefix: string }> }
) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const { prefix } = await params;
  const token = req.headers.get('authorization')!.slice(7);

  const res = await backendFetch(`/api/user/keys/${encodeURIComponent(prefix)}/settings`, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });

  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

// PATCH /api/connections/:prefix — change a connection's settings; its key and URLs stay the same
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ prefix: string }> }
) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const { prefix } = await params;
  const token = req.headers.get('authorization')!.slice(7);
  const body = await req.json();

  const res = await backendFetch(`/api/user/keys/${encodeURIComponent(prefix)}`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${token}` },
    body: JSON.stringify(body),
  });

  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { backendFetch } from '@/lib/api-client';

type Params = { params: Promise<{ prefix: string }> };

async function forward(req: NextRequest, { params }: Params, method: string, suffix: string, body?: string) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const { prefix } = await params;
  const token = req.headers.get('authorization')!.slice(7);
  const res = await backendFetch(`/api/user/keys/${encodeURIComponent(prefix)}${suffix}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}` },
    ...(body !== undefined ? { body } : {}),
  });

  const data = await res.json();
  const response = NextResponse.json(data, { status: res.status });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

// POST /api/connections/:prefix/url — show the saved MCP URL (needs a sign-in from the last two minutes)
export async function POST(req: NextRequest, context: Params) {
  return forward(req, context, 'POST', '/url/reveal');
}

// PUT /api/connections/:prefix/url — save the URL of a connection made before URLs were kept
export async function PUT(req: NextRequest, context: Params) {
  const body = JSON.stringify(await req.json());
  return forward(req, context, 'PUT', '/url', body);
}

// DELETE /api/connections/:prefix/url — forget the saved URL (the key keeps working)
export async function DELETE(req: NextRequest, context: Params) {
  return forward(req, context, 'DELETE', '/url');
}

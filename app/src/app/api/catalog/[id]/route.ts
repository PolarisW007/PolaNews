import type { NextRequest } from 'next/server';
import { getCatalogItem } from '@/lib/catalog/runtime';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  return getCatalogItem(req, id);
}

/**
 * app/api/directory/export/route.ts
 *
 * Read-only feed of the resource directory for another MADE180 product
 * (Common Table, the ACM client database). Machine to machine: there is no
 * session. The caller sends `Authorization: Bearer <DIRECTORY_EXPORT_KEY>`.
 * With no key set in the environment the feed is off and answers 404.
 *
 * It returns every ACTIVE resource in one response (the directory is small).
 * The caller keeps its own copy and retires whatever is no longer listed, so
 * there is no "changed since" to get wrong. Only the fields in FIELDS are
 * sent: internal notes, who edited a row and the search index are not.
 *
 * Nothing is accepted from the caller. No client or user data passes through
 * this route in either direction.
 *
 * Response shape:
 *   { generated_at: string, count: number, resources: [{ id, organization_name, ... }] }
 */

import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

export const dynamic = 'force-dynamic';

const FIELDS = [
    'id', 'organization_name', 'program_name', 'category', 'subcategory', 'service_type', 'service_description',
    'capacity', 'address', 'city', 'state', 'zip', 'phone', 'email', 'website', 'hours', 'point_of_contact',
    'qualifier_geography', 'qualifier_age', 'qualifier_income', 'qualifier_cohort', 'qualifier_misc',
    'required_documents', 'tips_tricks', 'languages', 'latitude', 'longitude', 'last_updated_at', 'updated_at',
] as const;

function keyMatches(sent: string, expected: string): boolean {
    const a = Buffer.from(sent);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: NextRequest) {
    const expected = process.env.DIRECTORY_EXPORT_KEY;
    if (!expected || expected.length < 24) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const header = request.headers.get('authorization') ?? '';
    const sent = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!sent || !keyMatches(sent, expected)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const rows = await query<{ r: Record<string, unknown> }>(
            `SELECT to_jsonb(res) AS r FROM resources res WHERE res.is_active = TRUE ORDER BY res.organization_name, res.id`
        );
        const resources = rows.map(({ r }) => Object.fromEntries(FIELDS.map((f) => [f, r[f] ?? null])));
        return NextResponse.json(
            { generated_at: new Date().toISOString(), count: resources.length, resources },
            { headers: { 'Cache-Control': 'no-store' } }
        );
    } catch (err) {
        console.error('Directory export error:', err);
        return NextResponse.json({ error: 'Failed to read the directory' }, { status: 500 });
    }
}

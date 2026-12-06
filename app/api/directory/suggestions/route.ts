/**
 * app/api/directory/suggestions/route.ts
 *
 * Where Common Table (the ACM client database) sends two things back to this
 * directory. Machine to machine: no session. The caller sends
 * `Authorization: Bearer <DIRECTORY_EXPORT_KEY>`, the same key as the feed.
 *
 *   { kind: "correction", resource_id, category?, description, suggested_correction? }
 *       Something is wrong with a resource. Filed as an ordinary flag, so it
 *       lands in the flags queue admins already work (app/admin/flags).
 *
 *   { kind: "new", key, resource: { organization_name, category, ... }, note? }
 *       A resource the ministries use that is not listed here. Added to the
 *       resources table ARCHIVED (is_active = FALSE), with a note saying where
 *       it came from, so nothing is published until an admin reviews it and
 *       makes it active. `key` is the caller's own id for it: sending the same
 *       one twice adds nothing the second time.
 *
 * Both are filed under one account of this product, named by email in
 * DIRECTORY_SUGGESTIONS_USER (flags need a person, and the history shows who).
 * With the key or that account missing the route answers 404 or 503.
 *
 * ONLY RESOURCE DETAILS ARE ACCEPTED. Nothing about a client, and nothing
 * about the person at the other end beyond "Common Table". Fields this route
 * does not know are dropped.
 */

import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { isValidCategory } from '@/lib/flags';
import { normalizeResourceInput } from '@/lib/resource-admin';

export const dynamic = 'force-dynamic';

const SENDER = 'Common Table (ACM)';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function keyMatches(sent: string, expected: string): boolean {
    const a = Buffer.from(sent);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: NextRequest) {
    const expected = process.env.DIRECTORY_EXPORT_KEY;
    if (!expected || expected.length < 24) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const header = request.headers.get('authorization') ?? '';
    const sent = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!sent || !keyMatches(sent, expected)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    try {
        const email = (process.env.DIRECTORY_SUGGESTIONS_USER ?? '').trim().toLowerCase();
        const filer = email
            ? (await query<{ id: string }>(`SELECT id FROM users WHERE lower(email) = $1 LIMIT 1`, [email]))[0]
            : undefined;
        if (!filer) {
            return NextResponse.json({ error: 'Suggestions are not set up on this directory yet.' }, { status: 503 });
        }

        if (body.kind === 'correction') {
            const resourceId = typeof body.resource_id === 'string' && UUID.test(body.resource_id) ? body.resource_id : null;
            const description = text(body.description, 2000);
            if (!resourceId || !description) {
                return NextResponse.json({ error: 'A correction needs resource_id and description.' }, { status: 400 });
            }
            const found = await query<{ id: string }>(`SELECT id FROM resources WHERE id = $1`, [resourceId]);
            if (!found.length) {
                return NextResponse.json({ error: 'Resource not found' }, { status: 404 });
            }
            const rows = await query<{ id: string }>(
                `INSERT INTO resource_flags (resource_id, flagged_by, category, description, suggested_correction)
                 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                [resourceId, filer.id, isValidCategory(body.category) ? body.category : 'other', `Sent from ${SENDER}. ${description}`, text(body.suggested_correction, 2000)]
            );
            return NextResponse.json({ ok: true, kind: 'correction', id: rows[0].id });
        }

        if (body.kind === 'new') {
            const key = text(body.key, 80);
            const raw = body.resource && typeof body.resource === 'object' ? (body.resource as Record<string, unknown>) : null;
            if (!key || !raw) {
                return NextResponse.json({ error: 'A new resource needs key and resource.' }, { status: 400 });
            }
            // Languages this directory does not list are left off rather than refusing the whole suggestion.
            let checked = normalizeResourceInput({ ...raw, latitude: null, longitude: null });
            if (checked.errors.some((e) => e.field === 'languages')) {
                checked = normalizeResourceInput({ ...raw, latitude: null, longitude: null, languages: [] });
            }
            if (checked.errors.length) {
                return NextResponse.json({ error: 'Validation failed', fieldErrors: checked.errors }, { status: 400 });
            }
            const d = checked.data;
            const note = text(body.note, 1000);
            const notes = `Suggested from ${SENDER} on ${new Date().toISOString().slice(0, 10)}. Not reviewed: it is archived until an admin makes it active.${note ? `\n${note}` : ''}`;
            const rows = await query<{ id: string }>(
                `INSERT INTO resources (
                    organization_name, program_name, category, subcategory, service_type, service_description, capacity,
                    address, city, state, zip, phone, email, website, hours, point_of_contact,
                    qualifier_geography, qualifier_age, qualifier_income, qualifier_cohort, qualifier_misc,
                    required_documents, tips_tricks, notes, languages, source, is_active, created_by, updated_by, import_key
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,'common_table',FALSE,$26,$26,$27)
                 ON CONFLICT (import_key) DO NOTHING RETURNING id`,
                [
                    d.organization_name, d.program_name, d.category, d.subcategory, d.service_type, d.service_description, d.capacity,
                    d.address, d.city, d.state, d.zip, d.phone, d.email, d.website, d.hours, d.point_of_contact,
                    d.qualifier_geography, d.qualifier_age, d.qualifier_income, d.qualifier_cohort, d.qualifier_misc,
                    d.required_documents, d.tips_tricks, notes, d.languages, filer.id, `common-table:${key}`,
                ]
            );
            if (!rows.length) {
                return NextResponse.json({ ok: true, kind: 'new', already: true });
            }
            // History starts with a "created" entry, as it does for a resource an admin adds.
            await query(
                `INSERT INTO resource_versions (
                    resource_id, version_number, edited_by, edit_summary, edit_kind,
                    organization_name, program_name, category, subcategory, service_type, service_description, capacity,
                    address, city, state, zip, phone, email, website, hours, point_of_contact,
                    qualifier_geography, qualifier_age, qualifier_income, qualifier_cohort, qualifier_misc,
                    required_documents, tips_tricks, notes, is_active, languages
                 ) SELECT id, 1, $2, $3, 'update',
                    organization_name, program_name, category, subcategory, service_type, service_description, capacity,
                    address, city, state, zip, phone, email, website, hours, point_of_contact,
                    qualifier_geography, qualifier_age, qualifier_income, qualifier_cohort, qualifier_misc,
                    required_documents, tips_tricks, notes, is_active, languages
                 FROM resources WHERE id = $1`,
                [rows[0].id, filer.id, `Created: suggested from ${SENDER}`]
            );
            return NextResponse.json({ ok: true, kind: 'new', id: rows[0].id });
        }

        return NextResponse.json({ error: 'kind must be "correction" or "new".' }, { status: 400 });
    } catch (err) {
        console.error('Directory suggestion error:', err);
        return NextResponse.json({ error: 'The suggestion could not be saved.' }, { status: 500 });
    }
}

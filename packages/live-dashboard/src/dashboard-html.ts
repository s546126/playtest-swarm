import { readFileSync } from 'node:fs';

/** Path of the single-file dashboard UI (packages/live-dashboard/assets/dashboard.html). */
export const DASHBOARD_HTML_PATH = new URL('../../assets/dashboard.html', import.meta.url);

/** The dashboard is one self-contained HTML file (no CDN, no build step). */
export const DASHBOARD_HTML: string = readFileSync(DASHBOARD_HTML_PATH, 'utf8');

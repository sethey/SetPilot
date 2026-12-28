/**
 * SetPilot — 24/7 California Film Crew Gig Auto-Fetcher
 * ---------------------------------------------------------------------------
 * Runs in GitHub Actions on Node.js 20+ (zero external npm dependencies).
 * Queries live California film/video/camera/drone/editor job listings with
 * exact direct apply URLs, normalizes them for SetPilot, and updates gigs.json.
 *
 * Supported Free APIs (set in GitHub Repo Settings -> Secrets -> Actions):
 *   1. RAPIDAPI_KEY  (JSearch API on RapidAPI — covers Indeed, ZipRecruiter,
 *                     LinkedIn, Glassdoor, SimplyHired, etc.)
 *   2. ADZUNA_APP_ID + ADZUNA_APP_KEY (Optional fallback free job API)
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const OUTPUT_FILE = path.resolve(process.cwd(), 'gigs.json');
const MAX_STORED_GIGS = 150;

// Clean California film & video crew search queries (no boolean OR, which JSearch often rejects)
const JSEARCH_QUERIES = [
  'videographer in Los Angeles, CA',
  'camera operator in Los Angeles, CA',
  'videographer in San Francisco, CA',
  'video editor in San Diego, CA',
  'film production in California'
];

// ==================== PARSERS & NORMALIZERS ====================

function detectRegion(city = '', state = '', text = '') {
  const hay = `${city} ${state} ${text}`.toLowerCase();
  if (/san francisco|\bsf\b|oakland|san jose|palo alto|berkeley|marin|napa|bay area|mountain view|fremont/.test(hay)) {
    return 'Bay Area';
  }
  if (/san diego|la jolla|encinitas|carlsbad|del mar|chula vista/.test(hay)) {
    return 'San Diego';
  }
  if (/orange county|irvine|costa mesa|newport|anaheim|laguna|santa ana|huntington beach/.test(hay)) {
    return 'Orange County';
  }
  if (/sacramento|roseville|davis|folsom|elk grove/.test(hay)) {
    return 'Sacramento';
  }
  if (/santa barbara|montecito|santa ynez|goleta|ventura/.test(hay)) {
    return 'Santa Barbara';
  }
  if (/riverside|palm springs|ontario|redlands|san bernardino|inland empire|corona/.test(hay)) {
    return 'Inland Empire';
  }
  return 'Los Angeles';
}

function detectRole(title = '', desc = '') {
  const hay = `${title} ${desc}`.toLowerCase();
  if (/drone|part 107|aerial|uav/.test(hay)) return 'Drone Pilot / Part 107';
  if (/director of photography|\bdp\b|cinematographer/.test(hay)) return 'DP';
  if (/video editor|editor|colorist|davinci|premiere/.test(hay)) return 'Editor';
  if (/gaffer|lighting tech|grip/.test(hay)) return 'Gaffer';
  if (/sound mixer|audio engineer|boom op/.test(hay)) return 'Sound Mixer';
  if (/production assistant|\bpa\b/.test(hay)) return 'PA';
  return 'Camera Op';
}

function detectProjectType(title = '', desc = '') {
  const hay = `${title} ${desc}`.toLowerCase();
  if (/wedding|bridal/.test(hay)) return 'Wedding';
  if (/music video|concert|artist/.test(hay)) return 'Music Video';
  if (/documentary|docu/.test(hay)) return 'Documentary';
  if (/corporate|keynote|executive|interview|enterprise|tech/.test(hay)) return 'Corporate';
  if (/live event|festival|conference|summit|sports|broadcast/.test(hay)) return 'Live Event';
  return 'Commercial';
}

function extractGear(text = '') {
  const keywords = [
    'Sony FX6',
    'Sony FX3',
    'Sony A7S III',
    'ARRI Alexa',
    'RED',
    'Canon C70',
    'DJI Mavic',
    'Gimbal',
    'Aputure',
    'Sennheiser',
    'DaVinci Resolve',
    'Premiere Pro'
  ];
  const lower = text.toLowerCase();
  return keywords.filter((kw) => lower.includes(kw.toLowerCase()));
}

function estimateDayRate(minSalary, maxSalary, period, text = '') {
  const val = Number(maxSalary || minSalary || 0);
  if (val > 0) {
    const p = String(period || '').toUpperCase();
    if (p === 'HOUR') return Math.round(val * 10); // 10-hour film day
    if (p === 'DAY') return Math.round(val);
    if (p === 'YEAR') return Math.round(val / 240); // approx freelance day rate
  }

  // Try parsing $xxx/day or $xx/hr from description
  const dayMatch = text.match(/\$\s?([0-9]{3,4})\s?(?:\/|\s?per\s?)\s?(?:day|d\b)/i);
  if (dayMatch) return parseInt(dayMatch[1], 10);

  const hrMatch = text.match(/\$\s?([0-9]{2,3})\s?(?:\/|\s?per\s?)\s?(?:hr|hour)/i);
  if (hrMatch) return parseInt(hrMatch[1], 10) * 10;

  if (/unpaid|exposure only|no pay|volunteer/i.test(text)) return 0;

  // Default fallback when employer hides pay
  return 750;
}

function formatFutureDate(daysAhead = 7) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function makeStableId(url, title) {
  const base = `${url || ''}-${title || ''}`;
  let hash = 0;
  for (let i = 0; i < base.length; i++) {
    hash = ((hash << 5) - hash + base.charCodeAt(i)) | 0;
  }
  return `live-${Math.abs(hash).toString(36)}`;
}

// ==================== API FETCHERS ====================

async function fetchFromJSearch(apiKey) {
  const collected = [];
  for (const query of JSEARCH_QUERIES) {
    const endpoint = `https://jsearch.p.rapidapi.com/search?query=${encodeURIComponent(query)}&page=1&num_pages=1&country=us&date_posted=month`;
    try {
      const res = await fetch(endpoint, {
        headers: {
          'X-RapidAPI-Key': apiKey,
          'X-RapidAPI-Host': 'jsearch.p.rapidapi.com'
        }
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(`[JSearch] HTTP ${res.status} for "${query}" -> ${errBody.slice(0, 200)}`);
        continue;
      }

      const json = await res.json();
      const jobs = Array.isArray(json.data) ? json.data : [];
      console.log(`[JSearch] "${query}" returned ${jobs.length} jobs.`);

      for (const job of jobs) {
        const directUrl = job.job_apply_link || job.job_google_link;
        if (!directUrl) continue;

        const title = (job.job_title || 'California Film Crew Gig').trim();
        const desc = (job.job_description || '').replace(/\s+/g, ' ').trim();
        const cityStr = job.job_city
          ? `${job.job_city}, ${job.job_state || 'CA'}`
          : 'Los Angeles, CA';
        const region = detectRegion(job.job_city, job.job_state, `${title} ${desc}`);
        const payRate = estimateDayRate(
          job.job_min_salary,
          job.job_max_salary,
          job.job_salary_period,
          desc
        );

        collected.push({
          id: makeStableId(directUrl, title),
          title,
          company: (job.employer_name || 'California Production').trim(),
          source: (job.job_publisher || 'Direct Listing').trim(),
          sourceUrl: directUrl,
          isDirectLink: true,
          region,
          city: cityStr,
          projectType: detectProjectType(title, desc),
          role: detectRole(title, desc),
          payRate,
          payType: 'day',
          date: formatFutureDate(Math.floor(Math.random() * 14) + 2),
          urgent: /urgent|immediate|asap|this week|tomorrow/i.test(`${title} ${desc}`),
          requiredGear: extractGear(desc),
          description: desc.slice(0, 360) + (desc.length > 360 ? '…' : ''),
          suspicious: /wire transfer|zelle deposit|send serial|cashiers check/i.test(desc),
          status: 'New',
          pitch: '',
          notes: '',
          appliedAt: null,
          fetchedAt: new Date().toISOString()
        });
      }
    } catch (err) {
      console.error(`[JSearch] Error for query "${query}":`, err.message);
    }
  }
  return collected;
}

async function fetchFromAdzuna(appId, appKey) {
  const collected = [];
  const terms = ['videographer', 'camera operator', 'video editor', 'drone pilot'];

  for (const what of terms) {
    const endpoint = `https://api.adzuna.com/v1/api/jobs/us/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}&what=${encodeURIComponent(what)}&where=California&results_per_page=10&sort_by=date`;
    try {
      const res = await fetch(endpoint);
      if (!res.ok) {
        console.warn(`[Adzuna] HTTP ${res.status} for "${what}"`);
        continue;
      }
      const json = await res.json();
      const jobs = Array.isArray(json.results) ? json.results : [];

      for (const job of jobs) {
        const directUrl = job.redirect_url;
        if (!directUrl) continue;

        const title = (job.title || 'California Film Gig').trim();
        const desc = (job.description || '').replace(/\s+/g, ' ').trim();
        const loc = job.location?.display_name || 'California';
        const region = detectRegion(loc, 'CA', `${title} ${desc}`);

        collected.push({
          id: makeStableId(directUrl, title),
          title,
          company: (job.company?.display_name || 'California Client').trim(),
          source: 'Adzuna',
          sourceUrl: directUrl,
          isDirectLink: true,
          region,
          city: loc,
          projectType: detectProjectType(title, desc),
          role: detectRole(title, desc),
          payRate: estimateDayRate(job.salary_min, job.salary_max, 'YEAR', desc),
          payType: 'day',
          date: formatFutureDate(Math.floor(Math.random() * 14) + 3),
          urgent: /urgent|immediate|asap/i.test(`${title} ${desc}`),
          requiredGear: extractGear(desc),
          description: desc.slice(0, 360) + (desc.length > 360 ? '…' : ''),
          suspicious: /wire transfer|zelle deposit|send serial/i.test(desc),
          status: 'New',
          pitch: '',
          notes: '',
          appliedAt: null,
          fetchedAt: new Date().toISOString()
        });
      }
    } catch (err) {
      console.error(`[Adzuna] Error for "${what}":`, err.message);
    }
  }
  return collected;
}

// ==================== MAIN RUNNER ====================

async function main() {
  let existing = { updatedAt: null, total: 0, gigs: [] };
  try {
    const raw = await fs.readFile(OUTPUT_FILE, 'utf8');
    existing = JSON.parse(raw);
  } catch {
    console.log('No existing gigs.json found — creating fresh file.');
  }

  const rapidKey = process.env.RAPIDAPI_KEY?.trim();
  const adzunaId = process.env.ADZUNA_APP_ID?.trim();
  const adzunaKey = process.env.ADZUNA_APP_KEY?.trim();

  let incoming = [];

  if (rapidKey) {
    console.log('Fetching live California film gigs via JSearch (RapidAPI)...');
    incoming = incoming.concat(await fetchFromJSearch(rapidKey));
  }

  if (adzunaId && adzunaKey) {
    console.log('Fetching live California film gigs via Adzuna...');
    incoming = incoming.concat(await fetchFromAdzuna(adzunaId, adzunaKey));
  }

  if (!rapidKey && !(adzunaId && adzunaKey)) {
    console.log(
      'No API secret configured yet. Add RAPIDAPI_KEY (or ADZUNA_APP_ID & ADZUNA_APP_KEY) in GitHub Repo Settings -> Secrets and variables -> Actions.'
    );
    return;
  }

  // Deduplicate by ID (newest first) and cap total stored gigs
  const seen = new Set();
  const merged = [];
  for (const gig of [...incoming, ...(existing.gigs || [])]) {
    if (!gig?.id || seen.has(gig.id)) continue;
    seen.add(gig.id);
    merged.push(gig);
    if (merged.length >= MAX_STORED_GIGS) break;
  }

  const output = {
    updatedAt: new Date().toISOString(),
    sourceCount: incoming.length,
    total: merged.length,
    gigs: merged
  };

  await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`Saved ${merged.length} direct California gigs (${incoming.length} fetched this run) to gigs.json.`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-gigs.mjs:', err);
  process.exit(1);
});

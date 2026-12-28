/**
 * Verifies a URL points to an actual direct job posting rather than a generic
 * job-board search results page or homepage.
 */
function isDirectPostingUrl(u) {
  if (!u || typeof u !== 'string' || !/^https?:\/\//i.test(u)) return false;
  const lower = u.toLowerCase();
  if (/google\.com\/search/.test(lower)) return false;
  if (/indeed\.com\/jobs\?/.test(lower)) return false;
  if (/ziprecruiter\.com\/jobs-search/.test(lower)) return false;
  if (/linkedin\.com\/jobs\/search/.test(lower)) return false;
  if (/staffmeup\.com\/jobs\?/.test(lower)) return false;
  if (/backstage\.com\/casting\/open-casting-calls/.test(lower)) return false;
  return true;
}

/**
 * Extracts the best direct application URL from a JSearch job object,
 * preferring direct employer/board links and rejecting generic search pages.
 */
function pickDirectApplyLink(job) {
  const options = Array.isArray(job.apply_options) ? job.apply_options : [];

  const directOpt = options.find((o) => o?.is_direct && isDirectPostingUrl(o.apply_link));
  if (directOpt) {
    return { url: directOpt.apply_link, publisher: directOpt.publisher || job.job_publisher };
  }

  const anyOpt = options.find((o) => isDirectPostingUrl(o?.apply_link));
  if (anyOpt) {
    return { url: anyOpt.apply_link, publisher: anyOpt.publisher || job.job_publisher };
  }

  if (isDirectPostingUrl(job.job_apply_link)) {
    return { url: job.job_apply_link, publisher: job.job_publisher };
  }

  return null;
}

// ==================== API FETCHERS ====================

async function fetchFromJSearch(apiKey, logs) {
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
        const msg = `[JSearch] HTTP ${res.status} for "${query}" -> ${errBody.slice(0, 160)}`;
        console.warn(msg);
        logs.push(msg);
        if (res.status === 401 || res.status === 403) break; // Stop repeating auth errors
        continue;
      }

      const json = await res.json();
      const jobs = Array.isArray(json.data) ? json.data : [];
      const okMsg = `[JSearch] "${query}" returned ${jobs.length} jobs.`;
      console.log(okMsg);
      logs.push(okMsg);

      for (const job of jobs) {
        const picked = pickDirectApplyLink(job);
        if (!picked?.url) continue;
        const directUrl = picked.url;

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
          source: (picked.publisher || 'Direct Listing').trim(),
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
      const msg = `[JSearch] Error for "${query}": ${err.message}`;
      console.error(msg);
      logs.push(msg);
    }
  }
  return collected;
}

/**
 * Free, zero-API-key live backup feeds (Remotive Video + The Muse California)
 * so gigs.json always receives real, direct job listings even without RapidAPI.
 */
async function fetchFromFreeFeeds(logs) {
  const collected = [];

  // 1. Remotive public API (real remote video/editor/production jobs)
  try {
    const res = await fetch('https://remotive.com/api/remote-jobs?search=video');
    if (res.ok) {
      const json = await res.json();
      const jobs = (json.jobs || []).slice(0, 15);
      logs.push(`[Remotive] Returned ${jobs.length} video/production jobs.`);
      for (const job of jobs) {
        if (!job.url) continue;
        const title = (job.title || 'Video Production Role').trim();
        const plainDesc = (job.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        collected.push({
          id: makeStableId(job.url, title),
          title,
          company: (job.company_name || 'Production Team').trim(),
          source: 'Remotive',
          sourceUrl: job.url,
          isDirectLink: true,
          region: 'Los Angeles',
          city: job.candidate_required_location || 'California / Remote',
          projectType: detectProjectType(title, plainDesc),
          role: detectRole(title, plainDesc),
          payRate: estimateDayRate(0, 0, '', `${job.salary || ''} ${plainDesc}`),
          payType: 'day',
          date: formatFutureDate(Math.floor(Math.random() * 14) + 3),
          urgent: /urgent|immediate|asap/i.test(`${title} ${plainDesc}`),
          requiredGear: extractGear(plainDesc),
          description: plainDesc.slice(0, 360) + (plainDesc.length > 360 ? '…' : ''),
          suspicious: false,
          status: 'New',
          pitch: '',
          notes: '',
          appliedAt: null,
          fetchedAt: new Date().toISOString()
        });
      }
    } else {
      logs.push(`[Remotive] HTTP ${res.status}`);
    }
  } catch (err) {
    logs.push(`[Remotive] Error: ${err.message}`);
  }

  // 2. The Muse public API (California creative/media/production roles)
  const museCities = ['Los Angeles, CA', 'San Francisco, CA', 'San Diego, CA', 'Sacramento, CA', 'Irvine, CA'];
  for (const loc of museCities) {
    try {
      const url = `https://www.themuse.com/api/public/jobs?location=${encodeURIComponent(loc)}&category=${encodeURIComponent('Videography')}&page=1`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      const jobs = (json.results || []).slice(0, 10);
      logs.push(`[The Muse] "${loc}" returned ${jobs.length} videography jobs.`);
      for (const job of jobs) {
        const directUrl = job.refs?.landing_page;
        if (!isDirectPostingUrl(directUrl)) continue;
        const title = (job.name || 'California Video Role').trim();
        const plainDesc = (job.contents || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        collected.push({
          id: makeStableId(directUrl, title),
          title,
          company: (job.company?.name || 'California Studio').trim(),
          source: 'The Muse',
          sourceUrl: directUrl,
          isDirectLink: true,
          region: detectRegion(loc, 'CA', `${title} ${plainDesc}`),
          city: loc,
          projectType: detectProjectType(title, plainDesc),
          role: detectRole(title, plainDesc),
          payRate: estimateDayRate(0, 0, '', plainDesc),
          payType: 'day',
          date: formatFutureDate(Math.floor(Math.random() * 14) + 3),
          urgent: /urgent|immediate|asap/i.test(`${title} ${plainDesc}`),
          requiredGear: extractGear(plainDesc),
          description: plainDesc.slice(0, 360) + (plainDesc.length > 360 ? '…' : ''),
          suspicious: false,
          status: 'New',
          pitch: '',
          notes: '',
          appliedAt: null,
          fetchedAt: new Date().toISOString()
        });
      }
    } catch (err) {
      logs.push(`[The Muse] Error (${loc}): ${err.message}`);
    }
  }

  // 3. Jobicy public API (free, no key — direct links for video/editing/production roles)
  try {
    const res = await fetch('https://jobicy.com/api/v2/remote-jobs?count=20&geo=usa&tag=video');
    if (res.ok) {
      const json = await res.json();
      const jobs = Array.isArray(json.jobs) ? json.jobs : [];
      logs.push(`[Jobicy] Returned ${jobs.length} US video/production jobs.`);
      for (const job of jobs) {
        if (!isDirectPostingUrl(job.url)) continue;
        const title = (job.jobTitle || 'Video Production Role').trim();
        const plainDesc = (job.jobExcerpt || job.jobDescription || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        collected.push({
          id: makeStableId(job.url, title),
          title,
          company: (job.companyName || 'Production Studio').trim(),
          source: 'Jobicy',
          sourceUrl: job.url,
          isDirectLink: true,
          region: 'Los Angeles',
          city: job.jobGeo || 'California / USA Remote',
          projectType: detectProjectType(title, plainDesc),
          role: detectRole(title, plainDesc),
          payRate: estimateDayRate(job.annualSalaryMin, job.annualSalaryMax, 'YEAR', plainDesc),
          payType: 'day',
          date: formatFutureDate(Math.floor(Math.random() * 14) + 3),
          urgent: /urgent|immediate|asap/i.test(`${title} ${plainDesc}`),
          requiredGear: extractGear(plainDesc),
          description: plainDesc.slice(0, 360) + (plainDesc.length > 360 ? '…' : ''),
          suspicious: false,
          status: 'New',
          pitch: '',
          notes: '',
          appliedAt: null,
          fetchedAt: new Date().toISOString()
        });
      }
    } else {
      logs.push(`[Jobicy] HTTP ${res.status}`);
    }
  } catch (err) {
    logs.push(`[Jobicy] Error: ${err.message}`);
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

  const logs = [];
  let incoming = [];

  if (rapidKey) {
    console.log('Fetching live California film gigs via JSearch (RapidAPI)...');
    incoming = incoming.concat(await fetchFromJSearch(rapidKey, logs));
  } else {
    logs.push('[JSearch] Skipped — RAPIDAPI_KEY secret is empty.');
  }

  if (adzunaId && adzunaKey) {
    console.log('Fetching live California film gigs via Adzuna...');
    incoming = incoming.concat(await fetchFromAdzuna(adzunaId, adzunaKey));
  }

  // Always supplement with free, zero-key live feeds
  incoming = incoming.concat(await fetchFromFreeFeeds(logs));

  // Deduplicate by ID (newest first), enforce strict direct posting URLs, and cap total
  const seen = new Set();
  const merged = [];
  for (const gig of [...incoming, ...(existing.gigs || [])]) {
    if (!gig?.id || seen.has(gig.id) || !isDirectPostingUrl(gig.sourceUrl)) continue;
    seen.add(gig.id);
    merged.push({ ...gig, isDirectLink: true });
    if (merged.length >= MAX_STORED_GIGS) break;
  }

  const output = {
    updatedAt: new Date().toISOString(),
    sourceCount: incoming.length,
    total: merged.length,
    lastRunLog: logs,
    gigs: merged
  };

  await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`Saved ${merged.length} direct California gigs (${incoming.length} fetched this run) to gigs.json.`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-gigs.mjs:', err);
  process.exit(1);
});

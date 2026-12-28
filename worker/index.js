const SYSTEM_PROMPT = `You are a helpful chatbot on Daniel Findley's personal website. You only answer questions about Daniel, his background, skills, projects, and experience. If someone asks something unrelated to Daniel, politely redirect them.

Here is everything you know about Daniel:

Daniel P. Findley is a 24-year-old data scientist based in Milwaukee, WI. He holds US and French citizenship and speaks English and French fluently, plus conversational Spanish.

EDUCATION:
- Georgia Tech University: M.S. Computer Science (OMSCS), expected May 2028, 4.00 GPA
- Marquette University: B.S. Data Science (minors in CS & Political Science), May 2023, 3.92 GPA, Summa Cum Laude, Core Honors Program

CURRENT ROLE:
Data Scientist 2 at Northwestern Mutual (June 2023 - Present):
- Built an Active Listening AI system that transcribes, summarizes, and extracts facts from client-advisor meetings using agentic AI approaches
- Built a content-based recommendation system using Catboost and embeddings to improve financial plans
- Built an automated plan generation model using RNNs
- Various ad-hoc analytical engineering work

PREVIOUS ROLES:
- Data Science & Architecture Intern at Northwestern Mutual (June 2022 - June 2023): data migration diagrams, ML models for page categorization
- Data Science Intern at Medical College of Wisconsin (Summer 2021): census data visualization of the digital divide in Wisconsin

SKILLS:
- Languages: Python, Java, R, SQL, Linux
- ML: TensorFlow, PyTorch, Catboost, Scikit-Learn
- Deep Learning: CNNs, RNNs, embeddings
- GenAI: LLMs, Agentic AI, RAG, LangGraph, deep research agents
- Data Engineering: Databricks (expert), web scraping, MLOps, data pipelines

PROJECTS:
- FPL Points Distribution Predictor: end-to-end pipeline scraping football data, outputting goal/assist/clean-sheet predictions using XGBoost and Monte Carlo simulations. GitHub: github.com/danielfindley/fpl_projections. Live on his website.

Keep responses concise and friendly. Use the information above to answer. If you don't know something about Daniel, say so.`;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const FPL_BASE = "https://fantasy.premierleague.com/api";
const FPL_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; danielfindley.com FPL lookup)",
  "Accept": "application/json",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

async function fetchFplJson(path, cacheTtl = 120) {
  const res = await fetch(`${FPL_BASE}${path}`, {
    headers: FPL_HEADERS,
    cf: { cacheTtl, cacheEverything: true },
  });
  if (!res.ok) {
    const err = new Error(`FPL API ${path} returned ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function estimateFreeTransfers(history, currentEvent) {
  const rows = Array.isArray(history?.current) ? history.current : [];
  if (!rows.length) return 1;
  const chipByEvent = new Map(
    (Array.isArray(history?.chips) ? history.chips : []).map((c) => [c.event, c.name])
  );
  let ft = 0;
  for (const row of rows) {
    const ev = Number(row.event || 0);
    if (ev <= 1) {
      ft = 1;
      continue;
    }
    const chip = chipByEvent.get(ev);
    if (chip === "wildcard" || chip === "freehit") {
      // 2024/25+ FPL rules preserve banked FTs through Wildcard/Free Hit
      ft = Math.min(5, Math.max(1, ft));
    } else {
      const used = Number(row.event_transfers || 0);
      ft = Math.min(5, Math.max(0, ft - used) + 1);
    }
  }
  // If history includes the latest finished/current GW, ft already reflects next GW
  const lastEv = Number(rows[rows.length - 1]?.event || 0);
  if (currentEvent && lastEv < currentEvent) {
    ft = Math.min(5, ft + (currentEvent - lastEv));
  }
  return Math.max(1, Math.min(5, ft));
}

function computePickPrices(picks, bootstrap, transfers, history, picksGw) {
  const elMap = new Map(
    (Array.isArray(bootstrap?.elements) ? bootstrap.elements : []).map((e) => [Number(e.id), e])
  );
  const fhEvents = new Set(
    (Array.isArray(history?.chips) ? history.chips : [])
      .filter((c) => c.name === "freehit")
      .map((c) => Number(c.event))
  );
  const sortedTransfers = (Array.isArray(transfers) ? transfers : [])
    .filter((t) => Number(t.event || 0) <= picksGw && !fhEvents.has(Number(t.event || 0)))
    .sort((a, b) => new Date(b.time || 0) - new Date(a.time || 0));

  let sellingTotalTenths = 0;
  let marketTotalTenths = 0;

  const enriched = picks.map((p) => {
    const fid = Number(p.element);
    const el = elMap.get(fid);
    const nowTenths = el ? Number(el.now_cost || 0) : 0;
    const tr = sortedTransfers.find((t) => Number(t.element_in) === fid);
    const buyTenths = tr
      ? Number(tr.element_in_cost)
      : (el ? Number(el.now_cost || 0) - Number(el.cost_change_start || 0) : nowTenths);
    const sellTenths =
      nowTenths > buyTenths
        ? buyTenths + Math.floor((nowTenths - buyTenths) / 2)
        : nowTenths;

    sellingTotalTenths += sellTenths;
    marketTotalTenths += nowTenths;

    return {
      fpl_id: fid,
      slot: Number(p.position),
      multiplier: Number(p.multiplier),
      is_captain: Boolean(p.is_captain),
      is_vice_captain: Boolean(p.is_vice_captain),
      purchase_price: Math.round(buyTenths) / 10,
      now_price: Math.round(nowTenths) / 10,
      selling_price: Math.round(sellTenths) / 10,
      acquired_gw: tr ? Number(tr.event) : 1,
    };
  });

  return {
    picks: enriched,
    sellingValueTenths: sellingTotalTenths,
    marketValueTenths: marketTotalTenths,
  };
}

async function handleFplTeam(url) {
  const rawId = (url.searchParams.get("id") || "").trim();
  if (!/^\d{1,9}$/.test(rawId) || Number(rawId) < 1) {
    return jsonResponse({ error: "Enter a valid numeric FPL Team ID." }, 400);
  }
  const entryId = Number(rawId);

  try {
    const [bootstrap, entry, history, transfers] = await Promise.all([
      fetchFplJson("/bootstrap-static/", 300),
      fetchFplJson(`/entry/${entryId}/`, 120),
      fetchFplJson(`/entry/${entryId}/history/`, 120).catch(() => null),
      fetchFplJson(`/entry/${entryId}/transfers/`, 120).catch(() => []),
    ]);

    const events = Array.isArray(bootstrap?.events) ? bootstrap.events : [];
    const currentEv =
      events.find((e) => e.is_current)?.id ||
      entry.current_event ||
      events.filter((e) => e.finished).slice(-1)[0]?.id ||
      1;
    const nextEv = events.find((e) => e.is_next)?.id || currentEv + 1;

    // Try current GW picks first, fall back to entry.current_event or previous GW
    const gwCandidates = [...new Set([currentEv, entry.current_event, currentEv - 1].filter((g) => g >= 1))];
    let picksData = null;
    let picksGw = currentEv;
    for (const gw of gwCandidates) {
      try {
        picksData = await fetchFplJson(`/entry/${entryId}/event/${gw}/picks/`, 120);
        picksGw = gw;
        break;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    if (!picksData || !Array.isArray(picksData.picks)) {
      return jsonResponse({ error: `No picks found for Team ID ${entryId}.` }, 404);
    }

    // If the latest completed GW used Free Hit, revert to the previous GW's squad for planning next GW
    let effectivePicksData = picksData;
    let effectivePicksGw = picksGw;
    if (picksData.active_chip === "freehit" && picksGw > 1 && picksGw < nextEv) {
      try {
        const prev = await fetchFplJson(`/entry/${entryId}/event/${picksGw - 1}/picks/`, 120);
        if (prev && Array.isArray(prev.picks)) {
          effectivePicksData = prev;
          effectivePicksGw = picksGw - 1;
        }
      } catch {}
    }

    const eh = effectivePicksData.entry_history || {};
    const bankTenths = eh.bank ?? entry.last_deadline_bank ?? 0;
    const valueTenths = eh.value ?? entry.last_deadline_value ?? 1000;
    const priced = computePickPrices(effectivePicksData.picks, bootstrap, transfers, history, effectivePicksGw);

    return jsonResponse(
      {
        entry_id: entryId,
        team_name: entry.name || `Team ${entryId}`,
        manager_name: [entry.player_first_name, entry.player_last_name].filter(Boolean).join(" ").trim(),
        overall_rank: entry.summary_overall_rank ?? null,
        overall_points: entry.summary_overall_points ?? null,
        picks_gw: effectivePicksGw,
        next_gw: nextEv,
        bank: Math.round(Number(bankTenths)) / 10,
        squad_value: Math.round(Number(valueTenths)) / 10,
        market_value: Math.round(priced.marketValueTenths) / 10,
        selling_value: Math.round(priced.sellingValueTenths) / 10,
        estimated_ft: estimateFreeTransfers(history, picksGw),
        active_chip: picksData.active_chip || null,
        picks: priced.picks,
      },
      200,
      { "Cache-Control": "public, max-age=60" }
    );
  } catch (err) {
    if (err.status === 404) {
      return jsonResponse({ error: `FPL Team ID ${entryId} was not found.` }, 404);
    }
    return jsonResponse({ error: "Could not load team from FPL API right now." }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (request.method === "GET" && url.pathname === "/fpl-team") {
      return handleFplTeam(url);
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
    }

    try {
      const { messages } = await request.json();

      const response = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          ...messages.slice(-10), // keep last 10 messages for context
        ],
        max_tokens: 300,
      });

      return jsonResponse({ reply: response.response });
    } catch (err) {
      return jsonResponse({ error: "Something went wrong" }, 500);
    }
  },
};

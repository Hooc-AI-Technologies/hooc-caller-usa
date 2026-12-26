import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KNOWLEDGE_PATH = path.resolve(__dirname, '../data/company_knowledge.json');

export function loadKnowledgeBase() {
  try {
    if (!fs.existsSync(KNOWLEDGE_PATH)) {
      return { company: {}, industries: [] };
    }
    return JSON.parse(fs.readFileSync(KNOWLEDGE_PATH, 'utf8'));
  } catch {
    return { company: {}, industries: [] };
  }
}

export function searchCompanyKnowledge(query = '') {
  const kb = loadKnowledgeBase();
  const q = String(query || '').trim().toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length > 1);

  const isOverview =
    tokens.length === 0 ||
    /^(overview|all|company|about|general|summary|industries|services|projects)$/i.test(q);

  if (isOverview) {
    return {
      company: kb.company,
      exactFacts: `${kb.company?.name || 'Hooc AI Technologies'}: ${kb.company?.stats?.projects || '730+'} projects, ${kb.company?.stats?.industries || '50+'} industries, ${kb.company?.stats?.clients || '50+'} clients. ${kb.company?.summary || ''}`,
      matches: (kb.industries || []).slice(0, 5),
    };
  }

  const scored = (kb.industries || [])
    .map((ind) => {
      const hay = `${ind.name} ${ind.description}`.toLowerCase();
      let score = 0;
      if (ind.name.toLowerCase().includes(q)) score += 10;
      for (const t of tokens) {
        if (ind.name.toLowerCase().includes(t)) score += 4;
        if (hay.includes(t)) score += 2;
      }
      return { ind, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.ind);

  return {
    company: kb.company,
    exactFacts: `${kb.company?.name || 'Hooc AI Technologies'}: ${kb.company?.stats?.projects || '730+'} projects, ${kb.company?.stats?.industries || '50+'} industries, ${kb.company?.stats?.clients || '50+'} clients.`,
    matches: scored,
  };
}

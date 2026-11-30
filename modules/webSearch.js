/**
 * Module 5: Web Search (lightweight supplement)
 *
 * When the local dataset misses (no Pokémon matched), this module
 * performs a supplementary web search using the DuckDuckGo Instant
 * Answer API — no API key required, minimal latency.
 *
 * Results are parsed into clean snippets and passed to the AI
 * responder as additional context.
 */

const config = require('../config');

/**
 * Search the web for supplementary Pokémon info.
 * @param {string} query - search query
 * @returns {Promise<object>} { success, results, source }
 */
async function search(query) {
  if (!config.webSearch.enabled) {
    return { success: false, reason: 'disabled', results: [] };
  }

  const searchQuery = `${query} ${config.webSearch.querySuffix}`;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    config.webSearch.timeoutMs
  );

  try {
    const url =
      `${config.webSearch.endpoint}?q=${encodeURIComponent(searchQuery)}` +
      `&format=json&no_html=1&skip_disambig=1`;

    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'PokedexBot/1.0' },
    });

    clearTimeout(timeout);

    if (!response.ok) {
      return {
        success: false,
        reason: `http_${response.status}`,
        results: [],
      };
    }

    const data = await response.json();
    const results = parseDuckDuckGoResponse(data, query);

    return {
      success: true,
      source: 'duckduckgo',
      results: results.slice(0, config.webSearch.maxResults),
    };
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === 'AbortError') {
      return { success: false, reason: 'timeout', results: [] };
    }
    return { success: false, reason: 'network', message: err.message, results: [] };
  }
}

/**
 * Parse DuckDuckGo Instant Answer response into clean snippets.
 */
function parseDuckDuckGoResponse(data, originalQuery) {
  const results = [];

  // Abstract (main answer)
  if (data.Abstract && data.AbstractText) {
    results.push({
      title: data.Heading || originalQuery,
      snippet: data.AbstractText,
      source: data.AbstractSource || 'DuckDuckGo',
      url: data.AbstractURL || '',
    });
  } else if (data.Abstract) {
    results.push({
      title: data.Heading || originalQuery,
      snippet: data.Abstract,
      source: data.AbstractSource || 'DuckDuckGo',
      url: data.AbstractURL || '',
    });
  }

  // Related topics
  if (data.RelatedTopics && Array.isArray(data.RelatedTopics)) {
    for (const topic of data.RelatedTopics) {
      if (topic.Text) {
        results.push({
          title: topic.Text.split('.')[0] || 'Related',
          snippet: topic.Text,
          source: 'DuckDuckGo',
          url: topic.FirstURL || '',
        });
      }
      if (results.length >= config.webSearch.maxResults) break;
    }
  }

  // Definition (if available)
  if (data.Definition) {
    results.push({
      title: 'Definition',
      snippet: data.Definition,
      source: data.DefinitionSource || 'DuckDuckGo',
      url: data.DefinitionURL || '',
    });
  }

  return results;
}

/**
 * Format search results into a context string for the AI prompt.
 */
function formatForPrompt(searchResults) {
  if (!searchResults.results || searchResults.results.length === 0) {
    return '';
  }

  return searchResults.results
    .map((r, i) => `[补充信息${i + 1}] ${r.title}: ${r.snippet}`)
    .join('\n');
}

module.exports = { search, formatForPrompt };

/**
 * Module 1: JEV Classifier
 *
 * Calls the TypeSafe System One API (jev-latest) with a single request
 * containing multiple questions:
 *   - request_type  (Choice): identify | compare | location | out_of_scope | generation_exceeded
 *   - is_comparison (Noul):   probability the user wants to compare
 *   - is_location   (Noul):   probability the user asks about catching
 *   - is_gen_exceed (Noul):   probability the query is about Gen 4+
 *   - clarification (Noul):   probability the query is too vague
 *
 * JEV returns typed answers + probabilities — no text generation,
 * minimal token consumption, fast response.
 */

const config = require('../config');

const JEV_QUESTIONS = {
  request_type: {
    type: 'choice',
    instructions:
      'What is the user asking about regarding Pokémon? ' +
      'The user is a Pokémon game player asking questions in Chinese. ' +
      'Classify the primary intent of their question.',
    criteria: {
      identify:
        'User describes a Pokémon by features (color, shape, type, stats, ' +
        'body form, abilities) and wants to know which Pokémon it is, or ' +
        'asks for a specific Pokémon\'s full profile data.',
      compare:
        'User wants to compare two or more Pokémon against each other, ' +
        'asks who is stronger, uses "vs" or "对比" or "比较".',
      location:
        'User asks where to find, catch, obtain, or encounter a specific ' +
        'Pokémon in the game. Keywords: 在哪抓, 怎么抓, 在哪获得, 位置.',
      out_of_scope:
        'The query is not about Pokémon identification, comparison, or ' +
        'catching. E.g. greetings, unrelated questions, game mechanics ' +
        'not tied to a specific Pokémon.',
      generation_exceeded:
        'The query mentions a Pokémon from Generation 4 or later, i.e. ' +
        'National Pokédex number above 386. Gen 4 examples: 波加曼, 草苗龟, ' +
        '小火猴, 路卡利欧, 骑拉帝纳, 帝牙卢卡, 帕路奇亚. Gen 5-9 examples: ' +
        '藤藤蛇, 炎武王, 甲贺忍蛙, 木木枭, 泪眼蜥, 新叶喵.',
    },
  },
  is_comparison: {
    type: 'noul',
    instructions:
      'Does the user explicitly want to compare two or more Pokémon ' +
      '(using "vs", "对比", "比较", "谁更强")?',
    criteria: {
      true: 'User mentions two or more Pokémon and asks to compare them.',
      false: 'No comparison between multiple Pokémon is requested.',
    },
  },
  is_location_query: {
    type: 'noul',
    instructions:
      'Does the user ask where to find, catch, or obtain a Pokémon?',
    criteria: {
      true: 'Question includes catching, location, or obtaining a Pokémon.',
      false: 'No location or catching question.',
    },
  },
  is_gen_exceeded: {
    type: 'noul',
    instructions:
      'Does the query reference a Pokémon from Generation 4 or later, ' +
      'meaning its National Pokédex number is greater than 386? ' +
      'Gen 4 examples: 波加曼(#393), 草苗龟(#387), 路卡利欧(#448), 骑拉帝纳(#487). ' +
      'Gen 5+ examples: 藤藤蛇(#495), 甲贺忍蛙(#658), 新叶喵(#906). ' +
      'Gen 1-3 (do NOT flag) examples: 妙蛙种子(#1), 皮卡丘(#25), 烈空坐(#384), 基拉祈(#385).',
    criteria: {
      true: 'The Pokémon mentioned has a National Pokédex number above 386.',
      false: 'All mentioned Pokémon are within Gen 1-3 (ID 1-386), or ' +
             'no specific Gen 4+ Pokémon is mentioned.',
    },
  },
  clarification_needed: {
    type: 'noul',
    instructions:
      'Is the user\'s query too vague or ambiguous to determine what ' +
      'they want? E.g. just says a single word with no context, or asks ' +
      'something very unclear.',
    criteria: {
      true: 'The query lacks enough detail to process.',
      false: 'The query is clear enough to act on.',
    },
  },
};

/**
 * Classify user input via JEV.
 * @param {string} userInput - raw user text
 * @param {object} [override] - per-request credentials from the client:
 *   { apiKey }. Falls back to config.jev (which has no key by default).
 * @returns {Promise<object>} structured classification result
 */
async function classify(userInput, override = {}) {
  const apiKey = override.apiKey || config.jev.apiKey;
  if (!apiKey) {
    return buildError('no_api_key', '尚未配置 JEV/TypeSafe API Key，已改用本地关键词分类');
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    config.jev.timeoutMs
  );

  try {
    const response = await fetch(config.jev.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        state: userInput,
        model: config.jev.model,
        questions: JEV_QUESTIONS,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (response.status === 429 || response.status === 529) {
      // Rate-limited or overloaded — retry once
      if (config.jev.retryCount > 0) {
        await sleep(config.jev.retryDelayMs);
        return classify(userInput);
      }
      return buildError('jev_rate_limited', 'JEV API rate limited');
    }

    if (!response.ok) {
      const errBody = await response.text();
      return buildError(
        `jev_http_${response.status}`,
        `JEV API returned ${response.status}: ${errBody.substring(0, 200)}`
      );
    }

    const data = await response.json();
    return parseJevResponse(data);
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === 'AbortError') {
      return buildError('jev_timeout', 'JEV API timed out (5s)');
    }
    return buildError('jev_network', err.message);
  }
}

/**
 * Parse the JEV API response into a clean classification object.
 */
function parseJevResponse(data) {
  const answers = data.answers || {};

  const rt = answers.request_type || {};
  const reqType = rt.choice || 'out_of_scope';
  const reqProbabilities = rt.probabilities || {};
  const reqConfidence = rt.confidence ?? 0;

  const isComp = answers.is_comparison?.noul ?? 0;
  const isLoc = answers.is_location_query?.noul ?? 0;
  const isGen = answers.is_gen_exceeded?.noul ?? 0;
  const isClar = answers.clarification_needed?.noul ?? 0;

  return {
    success: true,
    source: 'jev',
    classification: {
      request_type: reqType,
      request_type_probabilities: reqProbabilities,
      request_type_confidence: reqConfidence,
      is_comparison: isComp,
      is_location_query: isLoc,
      generation_exceeded: isGen,
      clarification_needed: isClar,
    },
    usage: data.usage || {},
  };
}

function buildError(reason, message) {
  return {
    success: false,
    source: 'jev',
    error: { reason, message },
    classification: null,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { classify };

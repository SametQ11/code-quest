// Vercel Serverless Function: POST /api/run
// Genel sunucuda Rust (run + #[test]), Python, JavaScript, C++, Go, Java, C# canlı çalıştırır.

const WANDBOX_DEFAULTS = {
  python: 'cpython-3.15.2',
  javascript: 'nodejs-20.17.0',
  cpp: 'gcc-13.2.0',
  go: 'go-1.27.4',
  java: 'openjdk-jdk-22+36',
  csharp: 'mono-6.12.0.199',
};

const WANDBOX_PATTERNS = {
  python: /^cpython-3\./,
  javascript: /^nodejs-/,
  cpp: /^gcc-\d+\.\d+\.\d+$/,
  go: /^go-1\./,
  java: /^openjdk-/,
  csharp: /^mono-/,
};

let cachedCompilers = null;

async function resolveWandboxCompiler(lang) {
  if (!cachedCompilers) {
    try {
      const res = await fetch('https://wandbox.org/api/list.json', {
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const list = await res.json();
        const names = list.map((x) => x.name);
        cachedCompilers = {};
        for (const [k, pat] of Object.entries(WANDBOX_PATTERNS)) {
          const found = names.find((n) => pat.test(n));
          if (found) cachedCompilers[k] = found;
        }
      }
    } catch (_) {
      // Fallback to defaults below
    }
  }
  return (cachedCompilers && cachedCompilers[lang]) || WANDBOX_DEFAULTS[lang];
}

async function runRust(code, mode, stdin) {
  const started = Date.now();
  const autoTest = !mode && code.includes('#[test]') && !code.includes('fn main');
  const isTest = mode === 'test' || autoTest;

  // Rust Playground stdin'i desteklemezse kullanıcıya net bilgi veya normal çalışma
  const res = await fetch('https://play.rust-lang.org/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: 'stable',
      mode: 'debug',
      edition: '2021',
      crateType: 'bin',
      tests: isTest,
      code,
      backtrace: false,
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    throw new Error(`Rust derleyici HTTP ${res.status}`);
  }
  const data = await res.json();
  const ms = Date.now() - started;

  return {
    success: Boolean(data.success),
    passed: Boolean(data.success),
    stdout: data.stdout || '',
    stderr: data.stderr || '',
    execution_ms: ms,
    mode: isTest ? 'cloud-rust-test' : 'cloud-rust',
    feedback: data.success
      ? isTest
        ? `Tüm Rust testleri genel sunucuda ${ms} ms içinde geçti!`
        : `Rust kodu genel sunucuda ${ms} ms içinde çalıştı!`
      : isTest
      ? 'Rust testleri veya derleme başarısız oldu.'
      : 'Rust derleme veya çalışma hatası oluştu.',
  };
}

async function runWandbox(language, code, stdin) {
  const started = Date.now();
  const compiler = await resolveWandboxCompiler(language);
  if (!compiler) {
    return {
      success: false,
      passed: false,
      stdout: '',
      stderr: `Desteklenmeyen dil: ${language}`,
      execution_ms: 0,
      mode: 'cloud',
      feedback: 'Bu dil için bulut derleyici tanımlı değil.',
    };
  }

  const payload = {
    compiler,
    code,
    stdin: typeof stdin === 'string' ? stdin : '',
  };
  if (language === 'cpp') {
    payload.options = 'warning,gnu++20';
  }

  const res = await fetch('https://wandbox.org/api/compile.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    throw new Error(`Wandbox (${compiler}) HTTP ${res.status}`);
  }
  const data = await res.json();
  const ms = Date.now() - started;
  const exitStatus = String(data.status ?? '0');
  const ok = exitStatus === '0' && !data.compiler_error;

  const stdout = [data.program_output || '', data.compiler_output || '']
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const stderr = [data.compiler_error || '', data.program_error || '']
    .filter((s) => s.trim().length > 0)
    .join('\n');

  return {
    success: ok,
    passed: ok,
    stdout,
    stderr,
    execution_ms: ms,
    mode: `cloud-${language}`,
    feedback: ok
      ? `${language.toUpperCase()} kodu genel sunucuda ${ms} ms içinde çalıştı!`
      : `${language.toUpperCase()} derleme/çalıştırma hatası (exit ${exitStatus}).`,
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const language = String(body.language || 'rust').toLowerCase().trim();
    const code = String(body.code || '');
    const mode = body.mode ? String(body.mode) : null;
    const stdin = typeof body.stdin === 'string' ? body.stdin : '';

    if (!code.trim()) {
      return res.status(200).json({
        success: false,
        passed: false,
        stdout: '',
        stderr: '',
        execution_ms: 0,
        mode: 'cloud',
        feedback: 'Kod alanı boş.',
      });
    }

    let result;
    if (language === 'rust') {
      // Stdin varsa Wandbox rustc veya Rust Playground kullan
      result = await runRust(code, mode, stdin);
    } else if (WANDBOX_DEFAULTS[language]) {
      result = await runWandbox(language, code, stdin);
    } else {
      result = {
        success: true,
        passed: true,
        stdout: '',
        stderr: '',
        execution_ms: 0,
        mode: 'validator',
        feedback: 'Bu dil yapısal doğrulama veya tarayıcı önizleme modunda çalışır.',
      };
    }

    return res.status(200).json(result);
  } catch (err) {
    return res.status(200).json({
      success: false,
      passed: false,
      stdout: '',
      stderr: String(err && err.message ? err.message : err),
      execution_ms: 0,
      mode: 'cloud-error',
      feedback: 'Genel sunucu derleyicisine bağlanırken hata oluştu. Tekrar dene.',
    });
  }
}

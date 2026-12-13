const test = require('node:test');
const assert = require('node:assert/strict');
const { discoverSources } = require('./source-discovery');
const { generateCategoryReport, callGeminiWithRetry, verifySearchAccess } = require('./generate-insight');
const { makeSnapshot, selectLatestInsights, getInsightSourceLink, loadInsightSnapshot, loadInsightDocument, verifiedPublishedCopy } = require('../js/insight-data');
const { publishedDocuments } = require('./build-site');
const { allowedUrl, fetchSource, verifyEvidence, publicationDates } = require('./source-verification');
const { saveToFirestore, validateApiConfiguration } = require('./generate-insight');
const { reportValues, savePayload } = require('../js/admin-editor');
const { isAdministrator } = require('../js/admin-auth');
const page = '<html><head><title>NIST publishes OT guide</title><meta property="article:published_time" content="2026-10-09"></head><main>' + 'NIST publishes new guidance for securing operational technology systems. '.repeat(5) + '</main></html>';

test('management discovery reaches recent news after pinned older highlights', async () => {
  const base = 'https://www.ukas.com/resources/latest-news/';
  const links = Array.from({length:8},(_,i)=>base+'notice-'+i+'/');
  const result = await discoverSources({
    category:'management-system',today:'2026-12-14',onlyOfficial:true,log:{warn(){}},
    fetchImpl:async url => new Response(url === base ? links.map(link=>'<a href="'+link+'">Notice</a>').join('') :
      url === links[7] ? '<title>Latest accreditation news</title><meta property="article:published_time" content="2026-12-11"><main>'+ 'An official update about management system accreditation. '.repeat(6)+'</main>' :
      url.startsWith(base) ? '<title>Older news</title><meta property="article:published_time" content="2026-03-01"><main>'+ 'An older official article. '.repeat(12)+'</main>' :
      '<a href="https://committee.iso.org/sites/tc176/home/news/content-left-area/news-and-updates/old.html">Older notice</a>',
      {headers:{'content-type':'text/html'}})
  });
  assert.deepEqual(result.sources.map(s=>s.url),[links[7]]);
});

test('no new source in official lists retains the failed supplementary search warning', async () => {
  const notice='https://committee.iso.org/sites/tc176/home/news/content-left-area/news-and-updates/old.html';
  const ukas='https://www.ukas.com/resources/latest-news/old/';
  const discovery=await discoverSources({category:'management-system',today:'2026-12-14',log:{warn(){}},
    search:async()=>{throw Object.assign(new Error('rate limited'),{status:429});},
    fetchImpl:async url=>new Response([notice,ukas].includes(url)?'<title>Old official notice</title><meta property="article:published_time" content="2026-01-01"><main>'+'Older management system news. '.repeat(12)+'</main>':'<a href="'+(url.includes('ukas.com')?ukas:notice)+'">Notice</a>',{headers:{'content-type':'text/html'}})
  });
  assert.equal(discovery.reason,'no-new-verified-source-in-checked-lists');
  assert.match(discovery.searchWarning,/HTTP 429/);
  const report=await generateCategoryReport('management-system','2026-12-14','',[],{discover:async()=>discovery});
  assert.equal(report.skip,true);
  assert.equal(report.searchWarning,discovery.searchWarning);
});

test('writer-added implications cannot reach source review or storage', async () => {
  const source = {url:'https://digital-strategy.ec.europa.eu/en/news/ai-challenge',title:'AI challenge',date:'2026-12-11',dates:['2026-12-11'],text:'The Commission has launched a challenge to develop AI-assisted vulnerability remediation solutions.',sha256:'fixture'};
  let reviews = 0;
  await assert.rejects(generateCategoryReport('cyber-security','2026-12-14','',[],{
    discover:async()=>({reason:'publisher index',sources:[source]}),
    ask:async(_,payload)=>{
      if (JSON.parse(payload).report) { reviews++; return {report:{supported:true,translationAccurate:true,issues:[]}}; }
      return {report:{title:'AI 챌린지',titleEn:'AI challenge',desc:'취약점 대응 기술 개발',descEn:'Developing vulnerability remediation solutions',fullContent:'<h4>국내 기업 시사점 및 대응 권고</h4><p>향후 기술 표준이 됩니다.</p>',fullContentEn:'<h4>Implications and Recommendations</h4><p>These solutions will become future standards.</p>',sourceQuoteNumber:1}};
    }
  }),/No report passed generation and review/);
  assert.equal(reviews,0);
});

test('Gemini retries honor provider cooldowns and keep search grounding enabled', async () => {
  const waits = [];
  const calls = [];
  const result = await callGeminiWithRetry('system', 'prompt', true, {
    log: {warn(){}}, wait: async ms => waits.push(ms),
    call: async (_, __, search, model) => {
      calls.push({search, model});
      if (calls.length < 3) throw Object.assign(new Error('rate limited'), {status:429, retryAfterMs:45000});
      return {report:{skip:true}};
    }
  });
  assert.deepEqual(waits, [45000,60000]);
  assert.ok(calls.every(c => c.search && c.model === 'gemini-3.1-flash-lite'));
  assert.equal(result.report.skip, true);
});

test('search access verification requires actual search queries and citations, not just model prose', async () => {
  for (const grounding of [{},{webSearchQueries:['query']},{groundingChunks:[{web:{uri:'https://csrc.nist.gov/News/2026/release'}}]}]) {
    await assert.rejects(verifySearchAccess(async()=>({report:{sourceTitle:'Claimed title'},grounding}),'2026-12-14'),/lacked search queries or publisher citations/);
  }
  const result=await verifySearchAccess(async(_,__,search)=>{
    assert.equal(search,true);
    return {report:{sourceTitle:'Official release'},grounding:{webSearchQueries:['site:csrc.nist.gov/News'],groundingChunks:[{web:{uri:'https://csrc.nist.gov/News/2026/release'}}]}};
  },'2026-12-14');
  assert.deepEqual(result,{model:'gemini-3.1-flash-lite',queries:1,citations:1});
});

test('writing uses the text model and carries the output schema through retries', async () => {
  const schema = {type:'object',properties:{supported:{type:'boolean'}},required:['supported']};
  let calls = 0;
  await callGeminiWithRetry('system','prompt',false,{
    schema,log:{warn(){}},wait:async()=>{},
    call:async(_,__,search,model,receivedSchema)=>{
      assert.equal(search, false);
      assert.equal(model, 'gemini-3.1-flash-lite');
      assert.equal(receivedSchema, schema);
      if (++calls === 1) throw Object.assign(new Error('busy'),{status:503});
      return {report:{supported:true}};
    }
  });
  assert.equal(calls, 2);
});

test('a verified official source is discovered without depending on AI search', async () => {
  const article = 'https://csrc.nist.gov/News/2026/new-guide';
  const result = await discoverSources({
    category:'cyber-security',today:'2026-12-13',preferOfficial:true,log:{warn(){}},
    search:async()=>assert.fail('AI search should not be called for a verified official candidate'),
    fetchImpl:async url => new Response(url === article ?
      '<title>Official cybersecurity guide</title><meta property="article:published_time" content="2026-12-11"><main>' +
      'The agency published an updated cybersecurity guide for public comment. '.repeat(5) + '</main>' :
      url === 'https://csrc.nist.gov/News/2026' ? '<a href="' + article + '">New guide</a>' : '<p>No relevant links</p>',
      {headers:{'content-type':'text/html'}})
  });
  assert.equal(result.reason, 'publisher index');
  assert.deepEqual(result.sources.map(s=>s.url), [article]);
});

test('daily quotas and permanent authorization errors are not retried', async () => {
  for (const error of [
    Object.assign(new Error('quota'), {status:429, quotaMetrics:['GenerateRequestsPerDayPerProjectPerModel']}),
    Object.assign(new Error('search unavailable on current plan'), {status:429, permanentSearchLimit:true}),
    Object.assign(new Error('denied'), {status:403})
  ]) {
    let calls = 0;
    await assert.rejects(callGeminiWithRetry('system','prompt',true,{
      log:{warn(){}}, wait:async()=>assert.fail('must not wait'),
      call:async()=>{calls++;throw error;}
    }), e=>e===error);
    assert.equal(calls, 1);
  }
});

test('zero search quotas are classified without exposing provider messages', async t => {
  const {EventEmitter}=require('node:events');
  const https=require('node:https');
  const {callGemini}=require('./generate-insight');
  t.mock.method(https,'request',(_,receive)=>{
    const request=new EventEmitter();
    request.setTimeout=()=>{};request.write=()=>{};
    request.end=()=>{
      const response=new EventEmitter();response.statusCode=429;response.headers={};receive(response);
      response.emit('data',Buffer.from(JSON.stringify({error:{message:'Google Search grounding is not available on free tier; key=DO_NOT_LOG_THIS',details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaValue:'0',quotaMetric:'grounded_requests'}]}]}})));
      response.emit('end');
    };
    return request;
  });
  await assert.rejects(callGemini('system','prompt',true),error=>{
    assert.equal(error.permanentSearchLimit,true);
    assert.deepEqual(error.quotaMetrics,['grounded_requests']);
    assert.equal(JSON.stringify(error).includes('DO_NOT_LOG_THIS'),false);
    assert.equal(error.message.includes('DO_NOT_LOG_THIS'),false);
    return true;
  });
});

test('a dated official FSCA announcement verifies its linked section without borrowing other page dates', async () => {
  const list = 'https://health.ec.europa.eu/medical-devices-sector_en';
  const forms = 'https://health.ec.europa.eu/medical-devices-sector/new-regulations/guidance-mdcg-endorsed-documents-and-other-guidance/pmsv-reporting-forms_en';
  const announcement = 'New Field Safety Corrective Action form - FSCA 4.0 PDF mandatory from 1st April 2027';
  const card = '<article class="ecl-card"><time datetime="2026-12-07T12:00:00Z"></time>' +
    '<div class="ecl-content-block__title"><a href="' + forms + '#fsca-pdf-40">' + announcement + '</a></div></article>';
  const quote = 'The FSCA 4.0 form is mandatory as from 1 April 2027.';
  const html = '<title>PMSV reporting forms</title><meta property="article:published_time" content="2020-01-01"><main>' +
    '<h2>MIR form updated 7 May 2026</h2><p>Unrelated MIR guidance.</p>' +
    '<h2>FSCA PDF 4.0</h2><p>' + (quote + ' ').repeat(5) + '</p>' +
    '<h2>Other forms</h2><p>Unrelated templates.</p></main>';
  const discover = body => discoverSources({
    category:'product-certification',today:'2026-12-13',onlyOfficial:true,log:{warn(){}},
    fetchImpl:async url => new Response(url === list ? card : body, {headers:{'content-type':'text/html'}})
  });
  const result = await discover(html);
  assert.equal(result.sources.length, 1);
  const source = result.sources[0];
  assert.equal(source.date, '2026-12-07');
  assert.deepEqual(source.dates, ['2026-12-07']);
  assert.equal(source.text.includes('MIR'), false);
  assert.equal(source.text.includes('Other forms'), false);
  assert.equal(source.dateEvidence.indexUrl, list);
  const verification = verifyEvidence({sourceTitle:source.title,sourcePublishedDate:source.date,sourceQuote:quote},source,'2026-12-13',14);
  assert.equal(verification.dateEvidence.announcementTitle, announcement);
  await assert.rejects(discover(html.replace('<h2>FSCA PDF 4.0</h2>', '<h2>Other guidance</h2>')), /Discovery incomplete/);
});

test('irrelevant articles never hide incomplete source retrieval', async () => {
  for (const incomplete of [false,true]) {
    const run = generateCategoryReport('cyber-security','2026-12-13','',[],{
      discover:async()=>({reason:'publisher index',sources:[{url:'https://csrc.nist.gov/News/2026/fixture',title:'Forum',date:'2026-12-03',text:'An unrelated forum about public policy.'}],incomplete}),
      ask:async()=>({report:{skip:true}})
    });
    if (incomplete) await assert.rejects(run,/Discovery incomplete/);
    else assert.deepEqual(await run,{skip:true,reason:'no-relevant-verified-source'});
  }
});

test('generator rejects a public Firebase key used as the Gemini secret without exposing key values', () => {
  const env = { GEMINI_API_KEY: 'private-gemini-example', FIREBASE_API_KEY: 'firebase-example', FIREBASE_PROJECT_ID: 'project-example' };
  assert.doesNotThrow(() => validateApiConfiguration(env, 'public-browser-example'));
  for (const key of ['firebase-example', 'public-browser-example']) {
    assert.throws(() => validateApiConfiguration({ ...env, GEMINI_API_KEY: ' ' + key + ' ' }, 'public-browser-example'), error => {
      assert.match(error.message, /Gemini/);
      assert.equal(error.message.includes(key), false);
      return true;
    });
  }
  assert.throws(() => validateApiConfiguration({ ...env, GEMINI_API_KEY: '' }, 'public-browser-example'), /환경변수/);
});

test('administrator UI requires the verified company Google identity', () => {
  const administrator = { email: 'sim@sgca-partners.com', emailVerified: true, providerData: [{ providerId: 'google.com' }] };
  assert.equal(isAdministrator(administrator), true);
  assert.equal(isAdministrator({ ...administrator, email: 'nicesam991003@gmail.com' }), false);
  assert.equal(isAdministrator({ ...administrator, emailVerified: false }), false);
  assert.equal(isAdministrator({ ...administrator, providerData: [{ providerId: 'password' }] }), false);
  assert.equal(isAdministrator(null), false);
});

test('public requests query only published reports; drafts require an authenticated administrator', async () => {
  const previous = { fetch: global.fetch, require: global.requireAdminAccess, headers: global.getInsightAuthHeaders };
  global.firebaseConfig = { projectId: 'demo-sgca', apiKey: 'example' };
  const calls = [];
  global.fetch = async (url, options) => { calls.push(options); return new Response(JSON.stringify([{ readTime: '2026-10-12T00:00:00Z' }])); };
  try {
    await loadInsightSnapshot();
    assert.equal(JSON.parse(calls[0].body).structuredQuery.where.fieldFilter.value.stringValue, 'published');
    assert.equal(calls[0].headers.Authorization, undefined);
    global.requireAdminAccess = async () => null;
    await assert.rejects(loadInsightSnapshot({ includeDrafts: true }), /sign in/);
    assert.equal(calls.length, 1);
    global.requireAdminAccess = async () => ({ email: 'sim@sgca-partners.com' });
    global.getInsightAuthHeaders = async () => ({ Authorization: 'Bearer simulated-token' });
    await loadInsightSnapshot({ includeDrafts: true });
    assert.equal(JSON.parse(calls[1].body).structuredQuery.where, undefined);
    assert.equal(calls[1].headers.Authorization, 'Bearer simulated-token');
  } finally { global.fetch = previous.fetch; global.requireAdminAccess = previous.require; global.getInsightAuthHeaders = previous.headers; }
});

test('server document decoding retains missing-date reports, sorts dates and preserves draft status', () => {
  const snapshot = makeSnapshot([
    { name: 'insights/old', fields: { createdAt: { timestampValue: '2026-09-01T00:00:00Z' }, sourceVerification: { mapValue: { fields: { status: { stringValue: 'verified' } } } } } },
    { name: 'insights/new', fields: { date: { stringValue: '2026-10-12' }, status: { stringValue: 'draft' } } }
  ]);
  assert.equal(snapshot.size, 2);
  assert.equal(snapshot.docs[0].id, 'new');
  assert.equal(snapshot.docs[0].data().status, 'draft');
  assert.equal(snapshot.docs[1].data().date, '2026-09-01');
  assert.equal(snapshot.docs[1].data().sourceVerification.status, 'verified');
});

test('individual report reads retry transient failures but never replace denied or deleted reports', async () => {
  const original=global.fetch;
  global.firebaseConfig={projectId:'demo-sgca'};
  let calls=0;
  global.fetch=async()=>{if(++calls===1)throw new TypeError('Failed to fetch');return new Response(JSON.stringify({name:'projects/demo-sgca/databases/(default)/documents/insights/existing',fields:{status:{stringValue:'draft'}},updateTime:'2026-10-12T00:00:00Z'}));};
  try {
    const report=await loadInsightDocument('existing');
    assert.equal(calls,2);assert.equal(report.status,'draft');assert.equal(report.id,'existing');
    for(const status of [403,404]) {
      calls=0;global.fetch=async()=>{calls++;return new Response('{}',{status});};
      await assert.rejects(loadInsightDocument('existing'));assert.equal(calls,1);
    }
  }finally{global.fetch=original;}
});

function publicCopy(project = 'sgca-platform-7abbc') {
  return {projectId:project,generatedAt:new Date().toISOString(),documents:[{
    name:`projects/${project}/databases/(default)/documents/insights/verified`,
    fields:{status:{stringValue:'published'},title:{stringValue:'Verified report'},link:{stringValue:'https://nist.gov/news/verified'},
      sourceVerification:{mapValue:{fields:{status:{stringValue:'verified'},url:{stringValue:'https://nist.gov/news/verified'},translationAccurate:{booleanValue:true}}}}}
  }]};
}
test('Safari 15 can load the report list, detail and verified copy without AbortSignal.timeout', async (t) => {
  const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  const originalProject = global.firebaseConfig;
  delete AbortSignal.timeout;
  global.firebaseConfig = { projectId: 'sgca-platform-7abbc' };
  t.after(() => {
    if (timeout) Object.defineProperty(AbortSignal, 'timeout', timeout);
    global.firebaseConfig = originalProject;
  });
  const copy = publicCopy();
  const report = copy.documents[0];
  let firestoreUnavailable = false;
  t.mock.method(global, 'fetch', async (url, { signal }) => {
    assert.equal(signal.aborted, false);
    if (url === 'data/insights.json') return Response.json(copy);
    if (firestoreUnavailable) throw new TypeError('Failed to fetch');
    return Response.json(url.endsWith(':runQuery') ? [{ document: report }] : report);
  });

  assert.equal((await loadInsightSnapshot({ preferStatic: true })).docs[0].id, 'verified');
  assert.equal((await loadInsightDocument('verified')).id, 'verified');
  firestoreUnavailable = true;
  const fallback = await loadInsightSnapshot({ preferStatic: true });
  assert.equal(fallback.docs[0].id, 'verified');
  assert.equal(fallback.generatedAt, copy.generatedAt);
});

test('a blocked browser API request can use only a fresh verified published copy', async () => {
  const original=global.fetch;global.firebaseConfig={projectId:'sgca-platform-7abbc'};let calls=[];
  global.fetch=async url=>{calls.push(url);if(url.startsWith('https://firestore.googleapis.com/'))throw new TypeError('Failed to fetch');return new Response(JSON.stringify(publicCopy()));};
  try {
    const snapshot=await loadInsightSnapshot({preferStatic:true});
    assert.equal(snapshot.size,1);assert.equal(snapshot.docs[0].data().status,'published');assert.ok(snapshot.generatedAt);
    assert.equal(calls.at(-1),'data/insights.json');assert.equal(calls.some(url=>url.includes('key=')),false);
  } finally {global.fetch=original;}
});
test('the published copy rejects stale, future, cross-project, draft and unverified content', () => {
  global.firebaseConfig={projectId:'sgca-platform-7abbc'};const copy=publicCopy();
  assert.equal(verifiedPublishedCopy(copy).size,1);
  assert.throws(()=>verifiedPublishedCopy({...copy,generatedAt:'2000-01-01T00:00:00Z'}),/out of date/);
  assert.throws(()=>verifiedPublishedCopy({...copy,generatedAt:new Date(Date.now()+86400000).toISOString()}),/out of date/);
  assert.throws(()=>verifiedPublishedCopy(publicCopy('other-project')),/out of date/);
  copy.documents[0].fields.status.stringValue='draft';assert.throws(()=>verifiedPublishedCopy(copy),/Invalid/);
  copy.documents[0].fields.status.stringValue='published';copy.documents[0].fields.sourceVerification.mapValue.fields.translationAccurate.booleanValue=false;
  assert.throws(()=>verifiedPublishedCopy(copy),/Unverified/);
});
test('permission failures do not silently switch an administrator or public request to a copy', async () => {
  const original=global.fetch;let calls=0;global.fetch=async()=>{calls++;return new Response('{}',{status:403});};
  try {await assert.rejects(loadInsightSnapshot({preferStatic:true}),/403/);assert.equal(calls,1);}finally{global.fetch=original;}
});
test('the website export includes only verified published reports and strips unrelated fields', () => {
  const doc=publicCopy().documents[0];doc.fields.internalNote={stringValue:'not for public export'};
  doc.fields.publishedAt={timestampValue:'2026-11-11T10:00:00Z'};
  const exported=publishedDocuments([{document:doc}]);assert.equal(exported.length,1);assert.equal(exported[0].fields.internalNote,undefined);
  assert.deepEqual(exported[0].fields.publishedAt,doc.fields.publishedAt);
  doc.fields.status.stringValue='draft';assert.throws(()=>publishedDocuments([{document:doc}]),/private/);
});
test('homepage shows a newly published older source without changing its source date or showing drafts', () => {
  const published = (id, date) => ({ id, date, status: 'published' });
  const newReport = { ...published('cswp50', '2026-11-02'), publishedAt: '2026-11-11T10:00:00Z' };
  const reports = [published('latest-source', '2026-11-09'), published('eu', '2026-11-04'),
    published('a', '2026-11-03'), published('b', '2026-11-03'), newReport,
    { id: 'draft', status: 'draft', date: '2026-11-12' }];
  const cards = selectLatestInsights(reports);
  assert.deepEqual(cards.map(report => report.id), ['cswp50', 'latest-source', 'eu', 'a']);
  assert.equal(cards[0].date, '2026-11-02');
});
test('no unverified, credential-bearing, unsafe or grounding links reach source buttons', () => {
  for (const link of ['#', 'javascript:alert(1)', 'http://cisa.gov/news', 'https://u:p@cisa.gov/news', 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/x']) assert.equal(getInsightSourceLink({ link }), '');
  assert.equal(getInsightSourceLink({ link: 'https://cisa.gov/news', sourceVerification: { status: 'review_required' } }), '');
  assert.equal(getInsightSourceLink({ link: 'https://cisa.gov/news' }), '');
  assert.equal(getInsightSourceLink({ link: 'https://cisa.gov/news', sourceVerification: { status: 'verified', url: 'https://cisa.gov/wrong' } }), '');
  assert.equal(getInsightSourceLink({ link: 'https://cisa.gov/news', sourceVerification: { status: 'verified', url: 'https://cisa.gov/news' } }), 'https://cisa.gov/news');
});
test('server failure and malformed response never resolve to an empty list', async () => {
  const original = global.fetch;
  global.firebaseConfig = { projectId: 'test', apiKey: 'test' };
  try {
    let calls = 0;
    global.fetch = async () => { calls++; return new Response('error', { status: 503 }); };
    await assert.rejects(loadInsightSnapshot(), /503/);
    assert.equal(calls, 2);
    global.fetch = async () => new Response('{}', { status: 200 });
    await assert.rejects(loadInsightSnapshot(), /Invalid/);
    global.fetch = async () => new Response(JSON.stringify([{ readTime: '2026-10-12T00:00:00Z' }]));
    assert.equal((await loadInsightSnapshot()).size, 0);
  } finally { global.fetch = original; }
});
test('source validation rejects misleading domains and redirects to nonpublishers', async () => {
  assert.throws(() => allowedUrl('https://cisa.gov.attacker.example/x', ['cisa.gov']));
  assert.throws(() => allowedUrl('https://127.0.0.1/x', ['cisa.gov']));
  await assert.rejects(fetchSource('https://cisa.gov/x', ['cisa.gov'], async () => new Response('', { status: 302, headers: { location: 'https://127.0.0.1/x' } })), /approved domains/);
});
test('grounding redirects resolve to a fetched publisher URL; HTTP 200 soft 404 is rejected', async () => {
  let calls = 0;
  const source = await fetchSource('https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc', ['nist.gov'], async () => ++calls === 1 ?
    new Response('', { status: 302, headers: { location: 'https://www.nist.gov/news/ot?utm_source=test' } }) :
    new Response(page, { headers: { 'content-type': 'text/html' } }));
  assert.equal(source.url, 'https://www.nist.gov/news/ot');
  assert.deepEqual(source.dates, ['2026-10-09']);
  await assert.rejects(fetchSource('https://nist.gov/x', ['nist.gov'], async () => new Response('<title>Page not found</title>' + page, { headers: { 'content-type': 'text/html' } })), /error or access/);
});
test('a valid URL alone is insufficient: exact title, quote and recent verified publication date are required', () => {
  const source = { url: 'https://nist.gov/news/ot', title: 'NIST publishes OT guide', text: 'NIST publishes new guidance for securing operational technology systems.', dates: ['2026-10-09'], sha256: 'test' };
  const report = { sourceTitle: source.title, sourceQuote: source.text, sourcePublishedDate: '2026-10-09' };
  assert.equal(verifyEvidence(report, source, '2026-10-12', 14).status, 'verified');
  assert.throws(() => verifyEvidence({ ...report, sourceQuote: 'Unrelated guidance about medical devices and healthcare systems.' }, source, '2026-10-12', 14), /quote/);
  assert.throws(() => verifyEvidence({ ...report, sourceTitle: 'Another report' }, source, '2026-10-12', 14), /title/);
  assert.throws(() => verifyEvidence({ ...report, sourcePublishedDate: '2026-10-11' }, source, '2026-10-12', 14), /date/);
  assert.throws(() => verifyEvidence(report, source, '2026-11-12', 14), /time window/);
  assert.deepEqual(publicationDates('<footer>Copyright 2026-10-12</footer>'), []);
});
test('storage rejects reports with no original, mismatched links or unchecked translations', async () => {
  await assert.rejects(saveToFirestore({ link: 'https://nist.gov/x' }), /Unverified/);
  await assert.rejects(saveToFirestore({ link: 'https://nist.gov/x', sourceVerification: { status: 'verified', url: 'https://nist.gov/x' } }), /Unverified/);
  await assert.rejects(saveToFirestore({ link: 'https://nist.gov/wrong', sourceVerification: { status: 'verified', translationAccurate: true, url: 'https://nist.gov/original' } }), /Unverified/);
  await assert.rejects(saveToFirestore({ sourceVerification: { status: 'verified', translationAccurate: true } }), /Unverified/);
});
test('storage creates the verified draft once and never overwrites it on retry', async t => {
  const { EventEmitter } = require('node:events');
  const { GoogleAuth } = require('google-auth-library');
  const https = require('node:https');
  const requests = [];
  const replies = [
    { status: 200, body: { writeResults: [{}] } },
    { status: 409, body: { error: { status: 'ALREADY_EXISTS' } } },
    { status: 403, body: { error: { status: 'PERMISSION_DENIED' } } }
  ];
  t.mock.method(GoogleAuth.prototype, 'getRequestHeaders', async () => ({ authorization: 'Bearer mock' }));
  t.mock.method(https, 'request', (options, receive) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.write = data => requests.push({ options, body: JSON.parse(data) });
    request.end = () => {
      const { status, body } = replies.shift();
      const response = new EventEmitter();
      response.statusCode = status;
      receive(response);
      response.emit('data', Buffer.from(JSON.stringify(body)));
      response.emit('end');
    };
    return request;
  });

  const link = 'https://nist.gov/news/example';
  const report = { link, sourceVerification: { status: 'verified', translationAccurate: true, url: link } };
  const first = await saveToFirestore(report);
  assert.equal(first.created, true);
  assert.match(first.id, /^source-[0-9a-f]{64}$/);
  assert.deepEqual(await saveToFirestore(report), { id: first.id, created: false });
  await assert.rejects(saveToFirestore(report), /403.*PERMISSION_DENIED/);
  for (const { options, body } of requests) {
    assert.match(options.path, /\/documents:commit$/);
    assert.equal(options.headers.authorization, 'Bearer mock');
    assert.equal(body.writes.length, 1);
    assert.deepEqual(body.writes[0].currentDocument, { exists: false });
    assert.ok(body.writes[0].update.name.endsWith('/insights/' + first.id));
    assert.deepEqual(body.writes[0].update.fields.status, { stringValue: 'draft' });
  }
});
test('editor fills every Korean and English field for both published reports and generated drafts', () => {
  const report = { id: 'existing', title: '한글 제목', titleEn: 'English title', category: 'cyber-security', date: '2026-10-12', link: 'https://nist.gov/news', desc: '요약', descEn: 'Summary', fullContent: '<p>본문</p>', fullContentEn: '<p>Body</p>', status: 'draft' };
  const values = reportValues(report);
  assert.equal(Object.keys(values).length, 9);
  assert.equal(values.fullContentEn, '<p>Body</p>');
  assert.equal(values.titleEn, 'English title');
  assert.equal(reportValues({ ...report, status: 'published' }).fullContent, '<p>본문</p>');
});
test('saving a draft stays draft without explicit approval; changed content invalidates previous review', () => {
  const values = reportValues({ title: '한글 제목', link: 'https://nist.gov/news' });
  const prior = { ...values, id: 'existing', status: 'draft', sourceVerification: { status: 'verified', url: values.link } };
  assert.equal(savePayload(values, prior, values, false).status, 'draft');
  assert.equal(savePayload(values, prior, values, true).status, 'published');
  const published = { ...prior, status: 'published' };
  assert.equal(savePayload(values, published, values, false).status, 'published');
  assert.equal(savePayload({ ...values, title: '수정 제목' }, published, values, false).status, 'draft');
  assert.equal(savePayload(values, null, null, false).status, 'draft');
});

test('reviewed edits preserve source identity and dates only for the same original URL', () => {
  const values = reportValues({title:'한글 제목',link:'https://nist.gov/news'});
  const prior = {...values,status:'published',sourceVerification:{status:'verified',url:values.link,title:'Original title',publishedDate:'2026-10-09',contentSha256:'old-hash'}};
  const saved = savePayload({...values,titleEn:'English title'},prior,values,true);
  assert.equal(saved.sourceVerification.title,'Original title');
  assert.equal(saved.sourceVerification.publishedDate,'2026-10-09');
  assert.equal(saved.sourceVerification.contentSha256,undefined);
  const changed = savePayload({...values,link:'https://nist.gov/other'},prior,values,true);
  assert.equal(changed.sourceVerification.title,undefined);
  assert.equal(changed.sourceVerification.publishedDate,undefined);
  const supplied = savePayload(values,prior,values,true,{title:'Reviewed title',publishedDate:'2026-10-10'});
  assert.equal(supplied.sourceVerification.title,'Reviewed title');
  assert.equal(supplied.sourceVerification.publishedDate,'2026-10-10');
});

test('grounded references survive title differences while generated URLs are ignored', async () => {
  const uri = 'https://csrc.nist.gov/News/2026/verified';
  const requested = [];
  const result = await discoverSources({category:'cyber-security',today:'2026-11-09',
    search:async()=>({report:{sourceTitle:'Title wording from model',link:'https://example.org/fake'},
      grounding:{groundingChunks:[{web:{uri,title:'Different publisher title'}}],groundingSupports:[{groundingChunkIndices:[0]}]}}),
    fetchImpl:async u=>{requested.push(u);return new Response('<title>Publisher title | CSRC</title><meta property="article:published_time" content="2026-11-04"><main><small id="news-date">November 09, 2026</small>'+ 'Verified publisher article content. '.repeat(12)+'</main>',{headers:{'content-type':'text/html'}});}
  });
  assert.deepEqual(requested,[uri]);
  assert.equal(result.sources[0].url,uri);
  assert.equal(result.sources[0].title,'Publisher title | CSRC');
  assert.equal(result.sources[0].date,'2026-11-09');
});

test('search skip can recover a fresh official article and preserves its displayed publication date', async () => {
  const base='https://digital-strategy.ec.europa.eu';
  const uri=base+'/en/news/cyber-statement';
  const calls=[];
  const result=await discoverSources({category:'cyber-security',today:'2026-11-09',
    search:async()=>({report:{skip:true},grounding:{}}),log:{warn(){}},
    fetchImpl:async u=>{
      calls.push(u);
      const body=u===base+'/en/news'?'<a href="/en/news/cyber-statement">Read</a><a href="https://example.org/en/news/cyber-fake">Ignore</a>':
        u===uri?'<title>Official Statement</title><header><li class="ecl-page-header__meta-item">Publication 04 November 2026</li></header><meta property="article:published_time" content="2026-11-03T23:00:00Z"><main>'+ 'Official statement body. '.repeat(15)+'</main>':'';
      return new Response(body,{status:body?200:503,headers:{'content-type':'text/html'}});
    }
  });
  assert.equal(result.reason,'publisher index');
  assert.equal(result.sources[0].date,'2026-11-04');
  assert.deepEqual(result.sources[0].dates,['2026-11-04']);
  assert.ok(!calls.some(u=>u.includes('example.org')));
});

test('failed search and unavailable official indexes are reported as failure, not no news', async () => {
  await assert.rejects(discoverSources({category:'cyber-security',today:'2026-11-09',
    search:async()=>{throw Error('Gemini API Error (503)');},fetchImpl:async()=>new Response('',{status:503}),log:{warn(){}}}),/Discovery incomplete/);
});

test('ISO committee publication date comes from the article byline, including news.html detail links', async () => {
  const list = 'https://committee.iso.org/sites/tc176/home/news.html';
  const article = new URL('news/content-left-area/news-and-updates/news.html', list).href;
  const response = body => new Response(body, { headers: { 'content-type': 'text/html' } });
  const html = '<title>ISO committee update</title><header class="entry-header">' +
    "<time class='updated' datetime='2026-11-03' pubdate>3 November 2026</time></header>" +
    '<main>' + 'The standard was released 23 October 2026. '.repeat(7) + '</main>';
  const result = await discoverSources({
    category: 'management-system', today: '2026-11-10', log: {warn(){}},
    search: async () => { throw Error('Search temporarily unavailable'); },
    fetchImpl: async url => response(url === list ? `<a href="${article}">Article</a>` : html)
  });
  assert.deepEqual(result.sources.map(({url,date}) => ({url,date})), [{url:article,date:'2026-11-03'}]);
  assert.deepEqual(publicationDates('<header class="entry-header"><time datetime="2026-11-08">Event date</time></header>'), []);
  assert.deepEqual(publicationDates('<header class="entry-header"><time pubdate datetime="2026-02-30">Invalid</time></header>'), []);
});

test('product discovery follows the official announcement and reads its same-publisher PDF after search skips', async () => {
  const base = 'https://health.ec.europa.eu';
  const list = base + '/medical-devices-sector_en';
  const article = base + '/latest-updates/mdcg-fixture-2026-11-03_en';
  const attachment = base + '/document/download/aabbcc-1234_en?filename=mdcg_fixture_en.pdf';
  const sentence = 'Official evidence supports the stated scope of this diagnostic guidance.';
  const stream = 'BT /F1 10 Tf 10 100 Td (' + (sentence + ' ').repeat(4) + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2000 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((value, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${value}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const calls = [];
  const result = await discoverSources({
    category: 'product-certification', today: '2026-11-10', log: {},
    search: async () => ({report:{skip:true}}),
    fetchImpl: async (url, options) => {
      calls.push(url);
      if (url === attachment) {
        assert.equal(options.redirect, 'error');
        return new Response(pdf, {headers:{'content-type':'application/pdf'}});
      }
      const html = url === list ? `<a href="${article}">Notice</a>` :
        `<title>Official notice</title><meta property="article:published_time" content="2026-11-03"><main><a class="ecl-file__download" href="${attachment}">Download</a><a class="ecl-file__download" href="https://example.com/document/download/abc_en?filename=spoof.pdf">Ignore</a></main>`;
      return new Response(html, {headers:{'content-type':'text/html'}});
    }
  });
  assert.deepEqual(calls,[list,article,attachment]);
  const source = result.sources[0];
  assert.equal(source.date,'2026-11-03');
  assert.equal(source.url,article);
  assert.ok(source.text.includes(sentence));
  assert.equal(verifyEvidence({sourceTitle:source.title,sourceQuote:sentence,sourcePublishedDate:source.date},source,'2026-11-10',14).attachmentUrl,attachment);
});

test('product discovery skips dated old cards and verifies a fresh article after a temporary 429', async () => {
  const base = 'https://health.ec.europa.eu';
  const list = base + '/medical-devices-sector_en';
  const old = base + '/latest-updates/old-guidance_en';
  const fresh = base + '/latest-updates/fresh-guidance_en';
  const card = (url, date) => `<article class="ecl-card"><time datetime="${date}T12:00:00Z"></time><a href="${url}">Read</a></article>`;
  const calls = [];
  const result = await discoverSources({
    category: 'product-certification', today: '2026-11-11', onlyOfficial: true, log: {warn(){}},
    fetchImpl: async url => {
      calls.push(url);
      if (url === list) return new Response(card(old, '2026-09-09') + card(fresh, '2026-11-03'), {headers:{'content-type':'text/html'}});
      assert.equal(url, fresh);
      if (calls.length === 2) return new Response('', {status:429, headers:{'Retry-After':'1'}});
      return new Response('<title>Official notice</title><meta property="article:published_time" content="2026-11-04"><main>' +
        'Official content about the scope of the guidance. '.repeat(7) + '</main>', {headers:{'content-type':'text/html'}});
    }
  });
  assert.deepEqual(calls, [list, fresh, fresh]);
  assert.deepEqual(result.sources.map(({url,date}) => ({url,date})), [{url:fresh,date:'2026-11-04'}]);
});

test('product discovery reports incomplete verification when a fresh source asks for a long cooldown', async () => {
  let requests = 0;
  await assert.rejects(discoverSources({
    category:'product-certification', today:'2026-11-11', onlyOfficial:true, log:{warn(){}},
    fetchImpl:async () => ++requests === 1 ?
      new Response('<a href="/latest-updates/guidance_en">Notice</a>', {headers:{'content-type':'text/html'}}) :
      new Response('', {status:429, headers:{'Retry-After':'120'}})
  }), /Discovery incomplete/);
  assert.equal(requests, 2);
});

test('a rejected article falls back to a different verified original without bypassing translation review', async () => {
  const source={url:'https://csrc.nist.gov/News/2026/verified',title:'Verified title',date:'2026-11-04',dates:['2026-11-04'],text:'Verified publisher statement with a long exact quotation for checking.',sha256:'fixture'};
  const rejected={...source,url:'https://csrc.nist.gov/News/2026/unrelated'};
  const modes=[];
  let requests=0;
  const report=await generateCategoryReport('cyber-security','2026-11-09','',[],{
    discover:async opts=>{
      modes.push(!!opts.onlyOfficial);
      if (opts.onlyOfficial) assert.ok(opts.existingLinks.includes(rejected.url));
      return opts.onlyOfficial?{reason:'publisher index',sources:[source]}:{reason:'grounded',sources:[rejected]};
    },
    ask:async(_, payload, useSearch)=>{
      assert.equal(useSearch,false);
      requests++;
      if (requests===1) return {report:{skip:true}};
      if (requests===2) return {report:{title:'한글',titleEn:'English',desc:'요약',descEn:'Summary',fullContent:'<p>본문</p>',fullContentEn:'<p>Body</p>',sourceTitle:'Model paraphrase',sourcePublishedDate:'2026-11-01',sourceQuoteNumber:1,link:'https://example.org/fake'}};
      const reviewedReport = JSON.parse(payload).report;
      assert.equal(reviewedReport.link,source.url);
      assert.equal(reviewedReport.sourceTitle,source.title);
      assert.equal(reviewedReport.sourcePublishedDate,source.date);
      return {report:{supported:true,translationAccurate:true,issues:[]}};
    }
  });
  assert.deepEqual(modes,[false,true]);
  assert.equal(requests,3);
  assert.equal(report.link,source.url);
  assert.equal(report.date,source.date);
  assert.equal(report.sourceVerification.translationAccurate,true);
});

for (const category of ['management-system', 'product-certification', 'cyber-security']) {
  test(category + ' uses exact numbered passages and requires a fresh review after a correction', async () => {
    const source = {
      url: 'https://csrc.nist.gov/News/2026/verified',
      title: 'Call for comments',
      date: '2026-11-04',
      dates: ['2026-11-04'],
      text: 'The agency invites comments on a proposed revision by December 18, 2026.',
      sha256: 'fixture'
    };
    const candidate = {
      title: '개정 제안에 대한 의견 수렴', titleEn: 'Call for comments on a proposed revision',
      desc: '의견 제출 마감은 12월 18일입니다.', descEn: 'Comments are due December 18.',
      fullContent: '<p>개정 제안에 대한 의견을 받습니다.</p>',
      fullContentEn: '<p>The agency invites comments on a proposed revision.</p>'
    };
    for (const rejection of ['quote', 'translation', 'json']) {
      let drafts = 0;
      let reviews = 0;
      const report = await generateCategoryReport(category, '2026-11-09', '', [], {
        discover: async () => ({reason: 'publisher index', sources: [source]}),
        ask: async (_, payload, useSearch, options) => {
          assert.equal(useSearch, false);
          const data = JSON.parse(payload);
          if (data.report) {
            assert.equal(options.schema.properties.translationAccurate.type, 'boolean');
            reviews++;
            assert.equal(data.report.sourceQuote, source.text);
            if (rejection === 'translation' && reviews === 1) {
              return {report: {supported: true, translationAccurate: false, issues: ['Check the Korean deadline.']}};
            }
            return {report: {supported: true, translationAccurate: true, issues: []}};
          }
          drafts++;
          assert.ok(options.schema.anyOf.some(branch=>branch.required.includes('sourceQuoteNumber')));
          if (rejection === 'json' && drafts === 1) {
            throw Object.assign(new Error('Gemini returned an invalid report JSON'), {code: 'INVALID_REPORT_JSON'});
          }
          assert.deepEqual(data.sourcePassages, [{number: 1, text: source.text}]);
          if (drafts === 2) {
            const expectedFeedback = {quote: /verbatim/, translation: /Korean deadline/, json: /valid JSON/};
            assert.match(data.previousReview.join(' '), expectedFeedback[rejection]);
          }
          const sourceQuoteNumber = rejection === 'quote' && drafts === 1 ? 9 : 1;
          return {report: {...candidate, sourceQuoteNumber, sourceQuote: 'Model supplied text must not replace publisher evidence.'}};
        }
      });
      assert.equal(drafts, 2);
      assert.equal(reviews, rejection === 'translation' ? 2 : 1);
      assert.equal(report.sourceVerification.translationAccurate, true);
    }
  });
}

test('non-binding guidance cannot be saved with unsupported immediate applicability', async () => {
  const source = {
    url: 'https://health.ec.europa.eu/latest-updates/guidance_en',
    title: 'Guidance',
    date: '2026-11-26',
    dates: ['2026-11-26'],
    text: 'The guidance describes technical documentation assessments and is not legally binding.',
    sha256: 'fixture'
  };
  let drafts = 0;
  let reviews = 0;
  await assert.rejects(generateCategoryReport('product-certification', '2026-11-30', '', [], {
    discover: async () => ({reason: 'publisher index', sources: [source]}),
    ask: async (_, payload) => {
      const data = JSON.parse(payload);
      if (data.report) {
        reviews++;
        return {report: {supported: true, translationAccurate: true, issues: []}};
      }
      drafts++;
      if (drafts === 2) assert.match(data.previousReview.join(' '), /not legally binding/);
      return {report: {
        title: '지침', titleEn: 'Guidance', desc: '문서 평가 안내', descEn: 'Assessment guidance',
        fullContent: '<p>즉시 적용되는 지침입니다.</p>',
        fullContentEn: '<p>The guidance is immediately applicable.</p>',
        sourceQuoteNumber: 1
      }};
    }
  }), /source legal qualification/);
  assert.equal(drafts, 2);
  assert.equal(reviews, 0);
});

test('non-binding guidance with a correctly qualified timeline still undergoes review', async () => {
  const source = {
    url: 'https://health.ec.europa.eu/latest-updates/guidance_en',
    title: 'Guidance', date: '2026-11-26', dates: ['2026-11-26'],
    text: 'The guidance describes technical documentation assessments and is not legally binding.',
    sha256: 'fixture'
  };
  let reviews = 0;
  const report = await generateCategoryReport('product-certification', '2026-11-30', '', [], {
    discover: async () => ({reason: 'publisher index', sources: [source]}),
    ask: async (_, payload) => {
      if (JSON.parse(payload).report) {
        reviews++;
        return {report: {supported: true, translationAccurate: true, issues: []}};
      }
      return {report: {
        title: '지침', titleEn: 'Guidance', desc: '문서 평가 안내', descEn: 'Assessment guidance',
        fullContent: '<p>법적 구속력이 없습니다. 별도의 즉시 시행일은 제시하지 않습니다.</p>',
        fullContentEn: '<p>This guidance is not legally binding. No separate immediate implementation date is specified.</p>',
        sourceQuoteNumber: 1
      }};
    }
  });
  assert.equal(reviews, 1);
  assert.equal(report.sourceVerification.translationAccurate, true);
});

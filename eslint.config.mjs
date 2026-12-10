// ESLint flat config。只做一件事：抓未定义变量与死代码，给拆大文件、搬目录当安全网；
// 不管代码风格（缩进、换行等见 .editorconfig）。fixtures/ 是被测的 AIUI 示例工程，不在检查范围。
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', '.runs/', '.engine/', 'fixtures/'] },
  js.configs.recommended,
  {
    // 约定：以下划线开头的名字表示「有意不用」（解构时剔除字段、占位参数等）。
    rules: {
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_', varsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
    },
  },
  {
    // 浏览器侧：host/、scenarios/、lib/（除 lib/node/）。故意不给 Node 全局，
    // 误用 process / Buffer 会被 no-undef 抓到，与 __tests__/architecture.test.mjs 互为双保险。
    files: ['host/**/*.js', 'scenarios/**/*.mjs', 'lib/**/*.mjs', 'lib/device-imu/**/*.js'],
    ignores: ['lib/node/**'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['bin/**/*.mjs', 'lib/node/**/*.mjs', 'scripts/**/*.mjs', '__tests__/**/*.mjs', 'eslint.config.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // 单一出处：本机状态放在哪、一条 lane 在盘上叫什么、adb 可执行文件怎么定、单次摘要怎么算、Host 头是不是回环名、文本 / JSON 回复与事件流（SSE）怎么写、按键的 Android 键码、设备序列号与 agentId 的文法、路径是不是 .aix 包的判断、LLM 的三个环境变量名与 INKLAB_NO_UPDATE（读与写分在两个模块里的环境变量名），只在定义它们的模块里写，别处 import
    // （见 docs/architecture/map.md §5）。新增这类约束都加在这一个 no-restricted-syntax 里：同名规则后者整体覆盖前者。
    files: ['lib/**/*.mjs', 'host/**/*.js', 'bin/**/*.mjs', 'scenarios/**/*.mjs'],
    ignores: ['lib/node/paths.mjs', 'lib/runtime-lock.mjs', 'lib/node/adb.mjs', 'lib/node/hash.mjs', 'lib/node/loopback.mjs', 'lib/node/reply.mjs', 'lib/node/device-input.mjs'],
    rules: {
      'no-restricted-syntax': ['error',
        { selector: "Literal[value='runtimes.lock.json']", message: '清单路径用 lib/node/paths.mjs 的 RUNTIMES_LOCK_PATH。' },
        { selector: "Literal[value='llm.local.json']", message: 'LLM 本地配置档路径用 lib/node/paths.mjs 的 LLM_LOCAL_CONFIG_PATH。' },
        {
          selector: "Literal[value='ink-glue.js'], Literal[value='engine.wasm'], TemplateElement[value.cooked=/(^|\\/)(ink-glue\\.js|engine\\.wasm)$/]",
          message: 'lane 的文件名用 lib/runtime-lock.mjs 的 LANE_FILES。',
        },
        {
          selector: "Literal[value='adb'], Literal[value='ADB'], TemplateElement[value.cooked='adb'], TemplateElement[value.cooked='ADB'], MemberExpression[property.name='ADB'], ObjectPattern > Property[key.name='ADB']",
          message: 'adb 可执行文件用 lib/node/adb.mjs 的 adbBinary()：别写死 \'adb\'，也别自己读 ADB 环境变量。',
        },
        {
          selector: "CallExpression:matches([callee.name='createHash'], [callee.property.name='createHash']):matches([arguments.0.value=/^(sha256|md5)$/], [arguments.0.quasis.length=1][arguments.0.quasis.0.value.cooked=/^(sha256|md5)$/])",
          message: '单次 sha256 / md5 摘要用 lib/node/hash.mjs 的 sha256Hex() / md5Hex()。',
        },
        {
          selector: 'Literal[regex.pattern=/localhost/]',
          message: 'Host 头是不是回环名用 lib/node/loopback.mjs 的 isLoopbackHost()，别另写一份正则。',
        },
        {
          selector: "Property[key.value=/^content-type$/i][value.value=/^(text\\/event-stream|text\\/plain|application\\/json; charset)/]",
          message: '文本 / JSON 回复与事件流（SSE）的响应头用 lib/node/reply.mjs 的 sendText() / sendJson() / openEventStream() / sseFrame() / sseComment()，别手写 content-type。',
        },
        {
          selector: "Literal[value=/input keyevent( |$)/], TemplateElement[value.cooked=/input keyevent( |$)/], ArrayExpression > Literal[value='input'] + Literal[value='keyevent']",
          message: '按键（Android 键码）用 lib/node/device-input.mjs 的 keyeventArgs() / keyeventCommand()：别手写 input keyevent 和键码。',
        },
        {
          selector: 'Literal[regex.pattern=/0-9\\._:-/]',
          message: '设备序列号的文法用 lib/node/adb.mjs 的 isAdbSerial()，别另写一份正则。',
        },
        {
          selector: 'Literal[regex.pattern=/\\^develop/]',
          message: 'agentId 的文法用 lib/node/device-agent.mjs 的 AGENT_ID_RE，别另写一份正则。',
        },
        {
          selector: "Literal[regex.pattern=/^\\\\\\.aix\\$$/i], BinaryExpression[right.value=/^\\.aix$/i], CallExpression[callee.property.name='endsWith'][arguments.0.value=/^\\.aix$/i]",
          message: '路径是不是 .aix 发布包用 lib/aix.mjs 的 isAixPath()，别另写一份后缀判断。',
        },
        {
          selector: 'Literal[value=/^INKLAB_LLM_(API_KEY|ENDPOINT|MODEL)$/], MemberExpression[property.name=/^INKLAB_LLM_(API_KEY|ENDPOINT|MODEL)$/], Property[key.name=/^INKLAB_LLM_(API_KEY|ENDPOINT|MODEL)$/]',
          message: 'LLM 的环境变量名用 lib/caps/llm.mjs 的 API_KEY_ENV / ENDPOINT_ENV / MODEL_ENV，别再抄一份字面量。',
        },
        {
          selector: "Literal[value='INKLAB_NO_UPDATE'], MemberExpression[property.name='INKLAB_NO_UPDATE'], Property[key.name='INKLAB_NO_UPDATE']",
          message: '「不检查新引擎」的环境变量名用 lib/node/engine-update.mjs 的 NO_UPDATE_ENV，别再抄一份字面量。',
        },
      ],
    },
  },
];

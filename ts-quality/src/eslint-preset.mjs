/**
 * @ptmind/ts-quality 统一 ESLint 9 Flat Config 预设。
 * 业务项目只需 3 行即可继承，并可按需覆盖目录分层、useEffect 或 AI SDK 规则开关。
 */
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import slopPlugin from "./plugin-slop.mjs";

export function createPtEslintConfig(options = {}) {
  const {
    ignores = ["**/dist/**", "**/build/**", "**/node_modules/**", "**/.next/**", "**/coverage/**"],
    maxFileLines = 400,
    maxFunctionLines = 100,
    allowUseEffect = false,
    allowEffectPathPattern,
    enableAiSdkV6Rules = true,
    uiPathPattern,
    forbiddenUiImportPatterns,
  } = options;

  const layerRuleConfig =
    uiPathPattern || forbiddenUiImportPatterns
      ? [
          "error",
          {
            ...(uiPathPattern ? { uiPathPattern } : {}),
            ...(forbiddenUiImportPatterns ? { forbiddenImportPatterns: forbiddenUiImportPatterns } : {}),
          },
        ]
      : "error";

  const useEffectRuleConfig = allowUseEffect
    ? "off"
    : allowEffectPathPattern
      ? ["error", { allowPathPattern: allowEffectPathPattern }]
      : "error";

  return tseslint.config(
    { ignores },
    js.configs.recommended,
    ...tseslint.configs.strict,
    {
      plugins: {
        pt: slopPlugin,
      },
      rules: {
        // --- 通用底座严格约束 ---
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
        "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
        "no-eval": "error",
        "no-implied-eval": "error",
        "no-new-func": "error",
        "max-lines": ["error", { max: maxFileLines, skipBlankLines: true, skipComments: true }],
        "max-lines-per-function": ["warn", { max: maxFunctionLines, skipBlankLines: true, skipComments: true }],

        // --- 四层防 Slop 与 Agent 研发护栏（报错即指令） ---
        "pt/no-raw-use-effect": useEffectRuleConfig,
        "pt/enforce-layer-boundaries": layerRuleConfig,
        "pt/require-zod-boundary": "error",
        "pt/agent-require-guardrails": "error",
        "pt/no-ai-sdk-legacy-api": enableAiSdkV6Rules ? "error" : "off",
        "pt/no-empty-catch": "error",
        "pt/no-unexplained-suppression": "error",
        "pt/no-bare-any-cast": "error",
      },
    },
    {
      // 测试文件允许稍长（便于组织多个用例），但仍受类型安全与反空 catch 约束
      files: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx"],
      rules: {
        "max-lines": "off",
        "max-lines-per-function": "off",
      },
    }
  );
}

export default createPtEslintConfig;

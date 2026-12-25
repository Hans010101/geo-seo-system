-- Model names shown on 平台配置 (collection itself reads PLATFORM_OPENROUTER_MODELS).
UPDATE platformConfigs SET modelVersion = CASE platform
  WHEN 'kimi' THEN 'moonshotai/kimi-k3.1-pro'
  WHEN 'deepseek' THEN 'deepseek/deepseek-v4.1-flash-1214'
  WHEN 'minimax' THEN 'minimax/minimax-m4'
  WHEN 'tongyi' THEN 'qwen/qwen4-max'
  WHEN 'zhipu' THEN 'z-ai/glm-5.4'
END WHERE platform IN ('kimi', 'deepseek', 'minimax', 'tongyi', 'zhipu');

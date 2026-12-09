import { codeReviewPrompts } from './code-review.ts';
import { codexPrompts } from './codex.ts';
import { imagePrompts } from './image.ts';

export const promptKinds = [
  { id: 'code-review', prefix: '', prompts: codeReviewPrompts },
  { id: 'image', prefix: '@create image\n文字や企業ロゴなし.\n', prompts: imagePrompts },
  { id: 'codex', prefix: '従業員約3000人の東証プライム上場企業に勤務しています.\n', prompts: codexPrompts },
] as const;

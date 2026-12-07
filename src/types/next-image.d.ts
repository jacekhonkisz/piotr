// next-env.d.ts is gitignored, so CI's `tsc --noEmit` (which runs before
// `next build` regenerates it) did not know how to type image imports such as
// `import logo from '@/app/icon.png'`. Reference Next's image types explicitly.
/// <reference types="next/image-types/global" />

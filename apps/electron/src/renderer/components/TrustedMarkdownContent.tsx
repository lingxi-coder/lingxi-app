import rehypeRaw from 'rehype-raw';
import { createMarkdownContent } from './MarkdownContent';

/** For explicitly trusted documents only. The default chat entry never imports the HTML parser. */
export const TrustedMarkdownContent = createMarkdownContent([rehypeRaw]);

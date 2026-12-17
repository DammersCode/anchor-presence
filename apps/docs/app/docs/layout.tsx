import type { ReactNode } from "react";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { source } from "@/lib/source";
import { slimPageTree } from "@/lib/slim-page-tree";
import { baseOptions } from "@/lib/layout.shared";
import { SkipLink } from "@/components/skip-link";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <SkipLink />
      <DocsLayout
        tree={slimPageTree(source.getPageTree())}
        {...baseOptions()}
        sidebar={{
          // each prefetched link reads one prerendered page, and the sidebar shows dozens of links
          prefetch: false,
          footer: (
            <a
              key="llms"
              href="/llms.txt"
              className="text-fd-muted-foreground hover:text-fd-foreground text-xs"
            >
              llms.txt
            </a>
          ),
        }}
      >
        {children}
      </DocsLayout>
    </>
  );
}

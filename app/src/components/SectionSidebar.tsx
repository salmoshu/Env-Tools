import type { ReactNode } from "react";

export type SectionGroup<Id extends string> = {
  group: string;
  items: { id: Id; label: string; sub: string; icon: string }[];
};

type Props<Id extends string> = {
  label: string;
  groups: SectionGroup<Id>[];
  view: Id;
  onSelect: (id: Id) => void;
  translate: (key: string) => string;
  children?: ReactNode;
};

export default function SectionSidebar<Id extends string>({
  label, groups, view, onSelect, translate, children,
}: Props<Id>) {
  return (
    <aside className="disk-sidebar">
      <nav className="disk-nav-groups" aria-label={label}>
        {groups.map(({ group, items }) => (
          <div key={group || "main"} className="disk-nav-group">
            {group && <span className="disk-nav-title">{translate(group)}</span>}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`disk-nav-item${view === item.id ? " active" : ""}`}
                aria-pressed={view === item.id}
                onClick={() => onSelect(item.id)}
              >
                <span className="disk-nav-icon" aria-hidden="true">{item.icon}</span>
                <span className="disk-nav-text">
                  <span className="disk-nav-label">{translate(item.label)}</span>
                  <span className="disk-nav-sub" title={translate(item.sub)}>{translate(item.sub)}</span>
                </span>
              </button>
            ))}
          </div>
        ))}
      </nav>
      {children}
    </aside>
  );
}

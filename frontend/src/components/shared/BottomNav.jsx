/**
 * @file src/components/shared/BottomNav.jsx
 * @description TEJAS Pay-1 (plan D-1): the bottom menu customers know from payment and bank apps, on phones and
 *   tablets only (below the `lg` breakpoint; the sidebar stays on laptops). The current page is marked with
 *   aria-current by NavLink. The full menu is still in the drawer behind the menu button.
 */
import { NavLink } from 'react-router-dom';
import Icon from '../common/Icon.jsx';

/** @param {{ items: Array<{ to: string, label: string, icon: string, end?: boolean }> }} props */
export default function BottomNav({ items }) {
  return (
    <nav aria-label="Quick menu" className="fixed inset-x-0 bottom-0 z-30 border-t border-gray-200 bg-white lg:hidden" data-testid="bottom-nav">
      <ul className="mx-auto flex max-w-md justify-between px-2">
        {items.map((item) => (
          <li key={item.to} className="flex-1">
            <NavLink
              to={item.to}
              end={item.end}
              className={({ isActive }) => `flex flex-col items-center gap-0.5 py-2 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary-500 ${isActive ? 'text-primary-700' : 'text-gray-600 hover:text-gray-900'}`}
            >
              <Icon name={item.icon} className="h-5 w-5" />
              {item.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

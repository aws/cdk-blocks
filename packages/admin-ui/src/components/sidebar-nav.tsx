// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

'use client';

import {
	ChartLine,
	Component,
	Gauge,
	Rocket,
	ScrollText,
	SlidersHorizontal,
	Terminal,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';

// No top-level `Resources`: a block's own resources are on the block, and the framework's are cards
// under `Blocks`. The whole-stack list stays at `/resources` (D62).
const NAV = [
	{ href: '/', label: 'Overview', icon: Gauge },
	// Declared before deployed: what the app says it has comes before what CFN shipped.
	{ href: '/blocks', label: 'CDK Blocks', icon: Component },
	// Next to Blocks: the playground calls the methods those blocks declare.
	{ href: '/playground', label: 'Playground', icon: Terminal },
	{ href: '/deployments', label: 'Deployments', icon: Rocket },
	{ href: '/logs', label: 'Logs', icon: ScrollText },
	{ href: '/usage', label: 'Usage', icon: ChartLine },
	{ href: '/settings', label: 'Settings', icon: SlidersHorizontal },
];

export function SidebarNav() {
	const pathname = usePathname();

	return (
		<nav className="flex flex-col gap-0.5 px-2">
			{NAV.map((item) => {
				const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
				const Icon = item.icon;
				return (
					<Link
						key={item.href}
						href={item.href}
						title={item.label}
						className={cn(
							'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] transition-colors',
							active ? 'bg-active text-fg' : 'text-fg-soft hover:bg-hover hover:text-fg',
						)}
					>
						<Icon size={15} strokeWidth={1.8} className={cn('shrink-0', active ? 'text-brand' : 'text-fg-dim')} />
						{/*
						 * The label stays in the DOM when the rail is collapsed and is hidden
						 * by CSS instead: the hover-expanded rail then needs no re-render, and
						 * the link's accessible name never depends on the collapsed state. The
						 * `title` covers the collapsed rail's tooltip.
						 */}
						<span className="primary-rail-label">{item.label}</span>
					</Link>
				);
			})}
		</nav>
	);
}

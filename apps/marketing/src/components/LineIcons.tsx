"use client";

import {
  ArrowCounterClockwiseIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  BroadcastIcon,
  CalendarDotsIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockIcon,
  CodeSimpleIcon,
  CopyIcon,
  CubeIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  InfoIcon,
  KeyIcon,
  LaptopIcon,
  ListIcon,
  LockIcon,
  MonitorIcon,
  MoonIcon,
  PauseIcon,
  PlayCircleIcon,
  PlayIcon,
  PlugsConnectedIcon,
  ShieldCheckIcon,
  SidebarSimpleIcon,
  StarIcon,
  SunIcon,
  TerminalIcon,
  XIcon,
  ChatsIcon,
  type Icon,
  type IconProps,
} from "@phosphor-icons/react";

type LineIconProps = IconProps & {
  animated?: boolean;
};

function wrap(PhosphorIcon: Icon, name: string) {
  function LineIcon({ size = 24, animated: _animated, ...props }: LineIconProps) {
    return <PhosphorIcon size={size} aria-hidden="true" focusable="false" {...props} />;
  }
  LineIcon.displayName = `LineIcon(${name})`;
  return LineIcon;
}

export const ArrowDownToLine = wrap(DownloadSimpleIcon, "ArrowDownToLine");
export const ArrowLeft = wrap(ArrowLeftIcon, "ArrowLeft");
export const ArrowRight = wrap(ArrowRightIcon, "ArrowRight");
export const ArrowUp = wrap(ArrowUpIcon, "ArrowUp");
export const ArrowUpRight = wrap(ArrowUpRightIcon, "ArrowUpRight");
export const Box = wrap(CubeIcon, "Box");
export const Cable = wrap(PlugsConnectedIcon, "Cable");
export const CalendarDays = wrap(CalendarDotsIcon, "CalendarDays");
export const Check = wrap(CheckIcon, "Check");
export const CheckCircle2 = wrap(CheckCircleIcon, "CheckCircle2");
export const CirclePlay = wrap(PlayCircleIcon, "CirclePlay");
export const Clock3 = wrap(ClockIcon, "Clock3");
export const Code2 = wrap(CodeSimpleIcon, "Code2");
export const Copy = wrap(CopyIcon, "Copy");
export const Database = wrap(DatabaseIcon, "Database");
export const GitBranch = wrap(GitBranchIcon, "GitBranch");
export const GitPullRequest = wrap(GitPullRequestIcon, "GitPullRequest");
export const Globe = wrap(GlobeIcon, "Globe");
export const Info = wrap(InfoIcon, "Info");
export const KeyRound = wrap(KeyIcon, "KeyRound");
export const Laptop = wrap(LaptopIcon, "Laptop");
export const LayoutPanelLeft = wrap(SidebarSimpleIcon, "LayoutPanelLeft");
export const Lock = wrap(LockIcon, "Lock");
export const Menu = wrap(ListIcon, "Menu");
export const MessagesSquare = wrap(ChatsIcon, "MessagesSquare");
export const Monitor = wrap(MonitorIcon, "Monitor");
export const Moon = wrap(MoonIcon, "Moon");
export const Pause = wrap(PauseIcon, "Pause");
export const Play = wrap(PlayIcon, "Play");
export const RadioTower = wrap(BroadcastIcon, "RadioTower");
export const RotateCcw = wrap(ArrowCounterClockwiseIcon, "RotateCcw");
export const ShieldCheck = wrap(ShieldCheckIcon, "ShieldCheck");
export const Star = wrap(StarIcon, "Star");
export const Sun = wrap(SunIcon, "Sun");
export const Terminal = wrap(TerminalIcon, "Terminal");
export const X = wrap(XIcon, "X");

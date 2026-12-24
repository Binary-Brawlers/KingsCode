import appIconUrl from "~/assets/kingscode-app-icon.svg";

export function KingsCodeAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="KingsCode" className={props.className} />;
}

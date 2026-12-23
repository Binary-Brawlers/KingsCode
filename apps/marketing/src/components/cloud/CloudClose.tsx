import { CloudActions, Sky } from "./CloudHero";

export function CloudClose() {
  return (
    <section className="cloud-close" aria-labelledby="cloud-close-title">
      <Sky>
        <i data-drift="-0.3">
          <i className="sky-islet left" />
        </i>
        <i data-drift="-0.16">
          <i className="sky-tower" />
        </i>
      </Sky>
      <div className="cloud-close-copy">
        <h2 id="cloud-close-title" data-in="">
          Your project belongs up here.
        </h2>
        <CloudActions />
      </div>
    </section>
  );
}

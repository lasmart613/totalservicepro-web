import Link from 'next/link';

export default function TutorialsNotFound() {
  return (
    <article className="tutorial-article">
      <p className="content-crumbs">
        <Link href="/tutorials">Tutorials</Link>
      </p>
      <h1>Tutorial not found</h1>
      <p className="tutorial-lead">That guide is not in the RepairPlanet tutorials catalog.</p>
      <p className="tut-featured-actions">
        <Link href="/tutorials" className="lp-btn lp-btn-primary">
          Back to tutorials
        </Link>
      </p>
    </article>
  );
}

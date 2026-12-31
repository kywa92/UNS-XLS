/**
 * The page tree: which pages each display selector key cycles through.
 */

import type { SectionKey } from '../keys.ts';
import type { Page } from '../page.ts';
import { DirectPage } from './direct.ts';
import { FlightPlanListPage } from './flight-plan-list.ts';
import { FlightPlanPage } from './flight-plan.ts';
import { AircraftWeightPage, FuelStatusPage } from './fuel-weight.ts';
import { HeadingVectorPage } from './heading.ts';
import { SensorMessagesPage, SystemMessagesPage } from './messages.ts';
import { NavigationPage1, NavigationPage2, NavigationPage3, NavigationPage4 } from './navigation.ts';
import { PlaceholderPage, PlanDateTimePage } from './placeholder.ts';
import { TripPlanPage } from './trip-plan.ts';
import { TuneCommPage, TuneNavPage, TuneTransponderPage } from './tune.ts';

function numbered(prefix: string, title: string, count: number, subtitles: readonly string[] = []): Page[] {
  const pages: Page[] = [];
  for (let i = 1; i <= count; i++) {
    const subtitle = subtitles[i - 1];
    pages.push(
      new PlaceholderPage({
        id: `${prefix}_${i}`,
        title,
        counter: `${i}/${count}`,
        ...(subtitle ? { subtitle } : {}),
      }),
    );
  }
  return pages;
}

export function buildSections(): Record<SectionKey, Page[]> {
  const plan = numbered('PLAN', 'PLAN', 8, [
    'FUEL STATUS', 'TRIP PLAN', 'FUEL PLAN', 'FUEL FLOW', '', 'AIRCRAFT WEIGHT', 'FDE', 'FDE COMPUTATION',
  ]);
  // FUEL FLOW, FDE and FDE COMPUTATION wait for the simulator's fuel flow and for the satellites.
  plan[0] = new FuelStatusPage();
  plan[1] = new TripPlanPage('trip');
  plan[2] = new TripPlanPage('fuel');
  plan[4] = new PlanDateTimePage();
  plan[5] = new AircraftWeightPage();

  return {
    NAV: [new NavigationPage1(), new NavigationPage2(), new NavigationPage3(), new NavigationPage4()],
    VNAV: numbered('VNAV', 'VNAV', 3),
    AFIS: [new PlaceholderPage({ id: 'AFIS_MENU', title: 'AFIS MENU' })],
    // In the order of FPL_ACTIVE and FPL_LIST (flight-plan.ts): the active plan, then the list of stored ones.
    FPL: [new FlightPlanPage({ plan: 'active' }), new FlightPlanListPage()],
    TERR: [
      new PlaceholderPage({
        id: 'TERRAIN',
        title: 'TERRAIN',
        note: 'DISPLAY NOT AVAILABLE',
      }),
    ],
    PLAN: plan,
    HDG: [new HeadingVectorPage()],
    // Three pages: the layout for an aircraft with two COMM radios.
    TUNE: [new TuneCommPage(), new TuneNavPage(), new TuneTransponderPage()],
    HOLD: [new PlaceholderPage({ id: 'POSITION_FIX', title: 'POSITION FIX' })],
    MSG: [new SystemMessagesPage(), new SensorMessagesPage()],
    // One page object for the whole section: the list of the active plan on as many pages as it takes, and the closest airports last.
    DTO: [new DirectPage()],
  };
}

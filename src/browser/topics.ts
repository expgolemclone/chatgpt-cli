import { createHash } from 'node:crypto';
import type { Profile } from './profiles.ts';

const topics: Record<string, `https://${string}`[]> = {
  '天気と地球': [
    'https://www.jma.go.jp/jma/kishou/know/yougo_hp/tenki.html',
    'https://www.jamstec.go.jp/shinkai6500/',
    'https://www.bosai.go.jp/activity_general/',
    'https://www.gsj.jp/geology/',
    'https://www.jishin.go.jp/resource/terms/',
    'https://www.mlit.go.jp/river/bousai/education/',
  ],
  '宇宙と科学': [
    'https://www.nao.ac.jp/astro/sky/',
    'https://www.jaxa.jp/projects/rockets/h3/index_j.html',
    'https://www.astroarts.co.jp/phenomena/',
    'https://www.miraikan.jst.go.jp/exhibitions/',
    'https://science.nasa.gov/mars/facts/',
    'https://www.kahaku.go.jp/tenji/',
    'https://edu.web.nhk/school/rika/',
  ],
  '自然と環境': [
    'https://www.env.go.jp/park/shiretoko/',
    'https://www.wwf.or.jp/activities/',
    'https://www.wbsj.org/activity/conservation/',
    'https://www.nacsj.or.jp/activities/',
    'https://www.nies.go.jp/pr/publications/kankyogi/',
    'https://www.eic.or.jp/ecoterm/',
  ],
  '動物園と水族館': [
    'https://www.aws-s.com/animals/',
    'https://churaumi.okinawa/area/the-kuroshio/',
    'https://www.kamogawa-seaworld.jp/facilities/',
    'https://sunshinecity.jp/aquarium/area/',
    'https://www.tobuzoo.com/zoo/',
    'https://www.city.asahikawa.hokkaido.jp/asahiyamazoo/zuroku/',
    'https://www.kaiyukan.com/about/exhibition/',
  ],
  '旅行': [
    'https://www.japan.travel/en/destinations/kanto/tokyo/',
    'https://www.visit-hokkaido.jp/feature/',
    'https://www.tohokukanko.jp/features/',
    'https://www.nagasaki-tabinet.com/feature',
    'https://www.okinawastory.jp/about/',
    'https://www.kagoshima-kankou.com/feature',
    'https://www.wakayama-kanko.or.jp/features/',
    'https://www.ana.co.jp/ja/jp/japan-travel-planner/',
  ],
  '街歩き': [
    'https://www.kyoto.travel/en/destinations/',
    'https://www.nagoya-info.jp/feature/',
    'https://www.gotokyo.org/jp/destinations/eastern-tokyo/asakusa/index.html',
    'https://www.feel-kobe.jp/area-guide/',
    'https://www.city.sapporo.jp/kurashi/kankyo_midori/ryokuka/index.html',
    'https://dive-hiroshima.com/feature/',
    'https://www.welcome.city.yokohama.jp/spot/',
  ],
  '歴史と文化': [
    'https://www.kyohaku.go.jp/jp/learn/',
    'https://www.edo-tokyo-museum.or.jp/p-exhibition/',
    'https://www.ndl.go.jp/modern/cha1/description01.html',
    'https://www.nagoyajo.city.nagoya.jp/learn/',
    'https://www.museum.or.jp/report',
    'https://www.rekihaku.ac.jp/exhibitions/room1/',
    'https://castle.kumamoto-guide.jp/history/',
  ],
  '美術とデザイン': [
    'https://www.mot-art-museum.jp/collection/',
    'https://benesse-artsite.jp/art/',
    'https://www.artizon.museum/collection/',
    'https://www.hiroshima-museum.jp/collection/',
    'https://www.nezu-muse.or.jp/jp/collection/',
    'https://www.polamuseum.or.jp/collection/',
    'https://www.mori.art.museum/jp/about/',
    'https://www.suntory.co.jp/sma/collection/',
  ],
  '音楽と舞台': [
    'https://www.yamaha.com/ja/musical_instrument_guide/piano/structure/',
    'https://www.t-bunka.jp/about/',
    'https://www.gakkihaku.jp/collection/',
    'https://www.ntj.jac.go.jp/kokuritsu/',
    'https://www.nhkso.or.jp/about/',
    'https://www.tpo.or.jp/about/',
    'https://www.njp.or.jp/about/',
  ],
  '料理': [
    'https://www.maff.go.jp/j/keikaku/syokubunka/k_ryouri/',
    'https://www.kikkoman.co.jp/homecook/basic/vege_cut/',
    'https://www.kagome.co.jp/vegeday/yasai/tomato/',
    'https://www.sbfoods.co.jp/spice-herb/',
    'https://www.kewpie.co.jp/recipes/knowledge/',
    'https://www.sirogohan.com/recipe/oyakodon/',
    'https://park.ajinomoto.co.jp/contents/basic/',
    'https://www.nisshin.com/welnavi/',
  ],
  '園芸と暮らし': [
    'https://www.duskin.jp/jiten/',
    'https://www.kincho-engei.co.jp/cultivation/',
    'https://www.honda.co.jp/tiller/yasai/popular/tomato/',
    'https://www.kubota.co.jp/kubotatanbo/rice/',
    'https://www.hana300.com/ajisai.html',
    'https://www.kao.com/jp/qa/',
  ],
  '鉄道': [
    'https://railway.jr-central.co.jp/train/shinkansen/n700s/',
    'https://www.jrkyushu.co.jp/trains/yufuinnomori/',
    'https://www.tobu.co.jp/railway/special_express/',
    'https://www.jr-odekake.net/railroad/train/',
    'https://www.tokyometro.jp/corporate/enterprise/passenger_rail/cars/index.html',
    'https://www.jrhokkaido.co.jp/train/',
    'https://www.keihan.co.jp/traffic/railfan/',
    'https://www.odakyu.jp/romancecar/features/line_up/',
  ],
  '公園と花': [
    'https://www.hamanako-gardenpark.jp/flower/',
    'https://www.showakinen-koen.jp/flower-information/',
    'https://www.tokyo-park.or.jp/park/rikugien/index.html',
    'https://www.expo70-park.jp/flower/',
    'https://www.hitachikaihin.jp/flower-plant/flower/nemophila.html',
    'https://awajihanasajiki.jp/flowering-archive/',
  ],
  'スポーツ': [
    'https://www.jfa.jp/rule/',
    'https://npb.jp/stadium/',
    'https://www.joc.or.jp/sports/',
    'https://www.jaaf.or.jp/guide/',
    'https://www.rugby-japan.jp/guide/',
    'https://www.bleague.jp/about/',
  ],
  '写真とものづくり': [
    'https://global.canon/ja/technology/',
    'https://www.ricoh-imaging.co.jp/japan/photo-life/',
    'https://www.sony.jp/ichigan/community/contents/',
    'https://www.eizo.co.jp/eizolibrary/',
    'https://www.olympus.co.jp/technology/',
    'https://nij.nikon.com/learn/phototech/manual/',
    'https://www.sigma-global.com/jp/shooting-with-sigma/',
  ],
  '読書とことば': [
    'https://www.aozora.gr.jp/cards/000081/files/456_15050.html',
    'https://www.bunka.go.jp/seisaku/kokugo_nihongo/',
    'https://www.jpf.go.jp/j/project/japanese/',
    'https://www.shinchosha.co.jp/bunko/',
    'https://www.nijl.ac.jp/koten/',
    'https://kotoba.ninjal.ac.jp/qa/',
  ],
  'プログラミング': [
    'https://doc.rust-lang.org/book/ch01-00-getting-started.html',
    'https://docs.python.org/ja/3/tutorial/introduction.html',
    'https://www.ruby-lang.org/ja/documentation/quickstart/',
    'https://go.dev/doc/tutorial/getting-started',
    'https://kotlinlang.org/docs/basic-syntax.html',
    'https://www.typescriptlang.org/docs/handbook/2/everyday-types.html',
  ],
  'Web開発': [
    'https://developer.mozilla.org/ja/docs/Web/CSS/Guides/Grid_layout/Basic_concepts',
    'https://ja.react.dev/learn',
    'https://ja.vite.dev/guide/',
    'https://docs.astro.build/ja/getting-started/',
    'https://ja.vuejs.org/guide/introduction',
    'https://nodejs.org/learn/getting-started/introduction-to-nodejs',
  ],
  'データ分析': [
    'https://www.postgresql.org/docs/current/tutorial-select.html',
    'https://redis.io/docs/latest/develop/data-types/',
    'https://dev.mysql.com/doc/refman/8.4/en/tutorial.html',
    'https://pandas.pydata.org/docs/getting_started/intro_tutorials/01_table_oriented.html',
    'https://numpy.org/doc/stable/user/absolute_beginners.html',
    'https://www.r-project.org/about.html',
  ],
  '開発ツール': [
    'https://git-scm.com/book/ja/v2',
    'https://kubernetes.io/ja/docs/concepts/overview/',
    'https://code.visualstudio.com/docs',
    'https://docs.freebsd.org/ja/books/handbook/',
    'https://nginx.org/en/docs/beginners_guide.html',
    'https://docs.docker.com/learn/content/what-is-a-container/',
    'https://docs.github.com/ja/get-started/using-github/hello-world',
  ],
};

const freshPool = () => Object.entries(topics).map(([topic, urls]) => ({ topic, urls: [...urls] }));
const draw = <T>(items: T[], byte: number) => items.splice(byte % items.length, 1)[0]!;

/** Draw topics without replacement per profile and URLs without replacement across the collection.
 * Stable ID order keeps plans independent of profile renames and the CLI's name filter. */
export function planPages(profiles: Profile[], seed: string) {
  let pool = freshPool();
  return new Map(profiles.toSorted((a, b) => a.id.localeCompare(b.id)).map(({ id }) => {
    const bytes = createHash('sha256').update(JSON.stringify([id, seed])).digest();
    const count = 3 + bytes[0]! % 3;
    if (pool.length < count) pool = freshPool();
    const choices = [...pool];
    const pages = Array.from({ length: count }, (_, i) => {
      const { topic, urls } = draw(choices, bytes[1 + i * 2]!);
      return { topic, url: draw(urls, bytes[2 + i * 2]!) };
    });
    pool = pool.filter(({ urls }) => urls.length);
    return [id, pages];
  }));
}

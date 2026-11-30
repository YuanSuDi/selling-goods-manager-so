
const puppeteer = require('puppeteer');



async function downloadImg(url, path) {
  let data = {title:"", content:""};
  let imgs = []

  const browser = await puppeteer.launch({
    headless: false,
  });
  const page = await browser.newPage();
  await page.goto(url);
  await page.waitForSelector("#altImages > ul > li.imageThumbnail.a-declarative > span >span > span > input");
  //#a-autoid-7 > span > input
  //#altImages > ul > li.imageThumbnail.a-declarative > span >span > span > input
  let titles = await page.$$(
    "#altImages > ul > li.imageThumbnail.a-declarative > span >span > span > input"
    //(links) => links.map((x) => x.)
    //(links) => links
  );

  console.log(titles);
  for (let index = 1; index < titles.length; index++) {
 
    titles[index].click();
    let selecter = "#main-image-container > ul > li.image.item.maintain-height.selected > span > span > div > img";

    //let selecter = "#main-image-container > ul > li.image.item.maintain-height > span > span > div > img"
    //等待大图加载完毕
    await sleep(1000)
    let itemImg = await page.$(selecter)
    //#main-image-container > ul > li.image.item.maintain-height.selected > span > span > div > img
    //#main-image-container > ul > li.image.item.itemNo2.maintain-height.selected > span > span > div > img
    //#main-image-container > ul > li.image.item.itemNo5.maintain-height.selected > span > span > div > img
    let src = await page.evaluate(el => el.getAttribute('src'), itemImg)
    console.log(src);

  }


  //主图 #landingImage
  let mainImg = await page.$("#landingImage")
  let src = await page.evaluate(el => el.getAttribute('src'), mainImg)
  console.log(src);
  //副图 #main-image-container > ul > li.image.item.maintain-height.selected > span > span > div > img
  //#main-image-container > ul > li.image.item.itemNo1.maintain-height.selected > span > span > div > img
  // let itemImgs = await page.$$("#main-image-container > ul > li > span > span > div > img")
  // console.log(itemImgs)
  // for (let index = 1; index < itemImgs.length; index++) {
  //   let src2 = await page.evaluate(el => el.getAttribute('src'), itemImgs[index])
  //   console.log(src2)
  // }
  
}

async function sleep (time) {
  return new Promise((resolve) => setTimeout(resolve, time));
}
downloadImg("https://www.amazon.co.jp/dp/B0CJ8S4ZWS?ref=myi_title_dp&th=1", "./")
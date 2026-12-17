/* سطر حقوق الملكية — شهب السحاب للوسائل التعليمية. نصّي فقط. العام من ساعة الجهاز ولا يقلّ عن 2026. */
(function(){
  function ar(s){ return String(s).replace(/\d/g, function(d){ return "٠١٢٣٤٥٦٧٨٩".charAt(d); }); }
  function parts(isAr){
    var y = Math.max(2026, new Date().getFullYear());
    if(!isAr) return ["All rights reserved © Shohb Alsahab Educational Resources", "· " + y];
    var d = ar(y) + "م";
    try{
      var hy = parseInt(new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn",{year:"numeric"}).format(new Date()).replace(/\D/g,""), 10);
      if(isFinite(hy) && hy > 1400 && hy < 1700) d += " / " + ar(hy) + "هـ";
    }catch(e){}
    return ["جميع الحقوق محفوظة © شهب السحاب للوسائل التعليمية", "· " + d];
  }
  function render(){
    var el = document.getElementById("appRights");
    if(!el) return;
    var isAr = (document.documentElement.lang || "ar").toLowerCase().indexOf("ar") === 0;
    var p = parts(isAr);
    el.lang = isAr ? "ar" : "en"; el.dir = isAr ? "rtl" : "ltr";
    el.setAttribute("role", "contentinfo");
    var s = el.style;
    s.fontSize = "12px"; s.lineHeight = "1.6"; s.opacity = ".75"; s.textAlign = "center"; s.marginTop = "12px";
    s.textWrap = "balance"; s.userSelect = "none"; s.webkitUserSelect = "none";
    el.textContent = "";
    var a = document.createElement("span"); a.textContent = p[0];
    var b = document.createElement("span"); b.textContent = p[1]; b.style.whiteSpace = "nowrap";
    el.appendChild(a); el.appendChild(document.createTextNode(" ")); el.appendChild(b);
  }
  window.renderRights = render;
  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", render); else render();
})();

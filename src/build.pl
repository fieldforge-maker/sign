# 실행: perl src/build.pl  ->  index.html
use strict; use FindBin; use Digest::SHA 'sha256_base64'; chdir $FindBin::Bin or die;
sub r { open my $f,'<:raw',$_[0] or die "$_[0]: $!"; local $/; my $s=<$f>; $s }
my $h=r('template.html');
sub put { my($k,$s)=@_; my $t="/*__${k}__*/"; my $i=index($h,$t); die $k if $i<0; substr($h,$i,length $t)=$s }
my %m=(PDFJS=>'lib/pdf.min.js',PDFLIB=>'lib/pdf-lib.min.js',WORKER=>'lib/pdf.worker.min.js',APP=>'app.js');
my @hash;
for my $k (sort keys %m){
  my $s=r($m{$k}); $s=~s{</(script)}{<\\/$1}gi; die $k if $s=~/<!--|\r/;
  my $b=sha256_base64($s); $b.='=' while length($b)%4; push @hash,"'sha256-$b'";
  put($k,$s);
}
# 보안 정책: 위 스크립트만 실행하고, 외부와의 통신은 모두 막는다
put('CSP', join '; ', "default-src 'none'", "script-src @hash", "worker-src blob:", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data: blob:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'");
open my $o,'>:raw',"../index.html" or die $!; print $o $h; close $o;
